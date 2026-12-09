# Browser port and vnet networking: work plan

Status: C1 implemented (see its implementation notes); C2 onwards is plan.
This file is the hand-off for the chunks below; each chunk is meant to be
finished, reviewed and fixed in one session.

Repos and pins:

| What | Where / pin |
|---|---|
| Yamagi Quake II fork | this repo, branch `ccr-7140e1e3-nzobhp` |
| vnet | `https://github.com/VenKamikaze/vnet.git`, tag `v0.5.0` (commit `8572c74`; identical sources to the local checkout's HEAD). No changes to vnet are needed (see D9) |
| Emscripten | 6.0.13 (the same pin and emsdk revision as vnet's `scripts/setup-emsdk.sh`) |
| SDL3 (Emscripten port) | git tag `release-3.4.2`, fed to emcc through `EMCC_LOCAL_PORTS` |
| CMake | >= 3.31 (this repo's `cmake_minimum_required`); the system has 3.28, PyPI has 3.31.10 |
| Demo data | `https://deponie.yamagi.org/quake2/idstuff/q2-314-demo-x86.exe`, MD5 `4d1cd4618e80a38db59304132ea0856c`; contains `baseq2/pak0.pak` (MD5 `27d77240466ec4f3253256832b54db8a`, 48 MB), `players/`, maps `demo1..3`, `demos/q2demo1.dm2`, `license.txt` |

---

## 1. Architecture

```
 browser tab                                         native
 ┌──────────────────────────────────────────┐        ┌──────────────────────────┐
 │ quake2.html / quake2.js  (loader, UI)     │        │ q2ded / quake2           │
 │ quake2.wasm  MAIN_MODULE                  │        │  unix/network.c          │
 │   engine (client + server + common)       │        │   ├ loopback             │
 │   GLES3 renderer, linked statically       │        │   ├ UDP sockets (as now) │
 │   SDL3 port (video, input, audio)         │        │   └ vnet driver ─┐       │
 │   vnet (RELAY_AUTO: WebTransport → WS)    │        │     RELAY_UDP    │       │
 │   net_vnet.c + net_frag.c (driver, shim)  │        └──────────────────┼───────┘
 │ <gamedir>/game.wasm  SIDE_MODULE, dlopen  │                           │ UDP 7777
 │ MEMFS: /q2/<gamedir>/*.pak (fetched or    │   WS 8080 / WT 443  ┌──────┴──────┐
 │   uploaded); IDBFS: ~/.yq2 (cfg, saves)   │ ───────────────────▶│ vnet relay  │
 └──────────────────────────────────────────┘                      │ (Go, rooms) │
                                                                   └─────────────┘
```

- **One wasm for the engine.** Client, server, common code, the GLES3 renderer
  (WebGL2), SDL3 and vnet are one `MAIN_MODULE`. The renderer's `dlopen` is
  replaced by a direct `GetRefAPI` call under `__EMSCRIPTEN__`.
- **Game logic stays a loadable module.** `game.wasm` is an Emscripten
  `SIDE_MODULE`, loaded with `dlopen` from `<gamedir>/game.wasm` exactly like
  `game.so` today, so a mod is a drop-in `game.wasm` plus paks; no engine
  rebuild.
- **Networking.** Single player keeps the in-process loopback. Everything that
  leaves the process goes either through the existing UDP sockets (native only)
  or through the new vnet driver (browser always; native when a relay is
  configured). The driver adds a 1-byte header to every relay datagram and
  splits packets above 1099 bytes into two fragments, because Quake II sends up
  to `MAX_MSGLEN` = 1400 and vnet carries at most 1100.
- **Rooms instead of IP addresses.** Hosting a multiplayer game
  (`maxclients > 1`) through vnet creates a relay room; the host is
  `10.0.0.1`, its server socket port 27910. Others join with
  `connect room:K7M2QX`. Browsers and native processes (including `q2ded`
  over relay-UDP) share rooms.
- **Main loop.** `Qcommon_Mainloop`'s `while (1)` becomes
  `emscripten_set_main_loop` (requestAnimationFrame) calling
  `Qcommon_Frame(elapsed)`. `setjmp(abortframe)` is re-armed per frame, so
  `Com_Error(ERR_DROP)` keeps working.

---

## 2. Key decisions

**D1. Build system: CMake (via `emcmake`) for the Emscripten build, the
vnet-enabled native build and the tests.**
- `emcmake` supplies the toolchain; per-target flags (MAIN_MODULE vs
  SIDE_MODULE, `-fPIC`, link options, shell file) are natural target
  properties, whereas the GNU Makefile would need a new `YQ2_OSTYPE` branch
  threaded through its per-OS logic plus manual per-target flag handling.
- vnet ships a CMake target `vnet::vnet` that already does the Emscripten
  link (`websocket.js`) and the POSIX feature macros; `FetchContent` with
  `GIT_REPOSITORY` + `GIT_TAG v0.5.0` pins it and works through networks that
  block archive downloads. Local development can point at a checkout with
  `-DFETCHCONTENT_SOURCE_DIR_VNET=/path/to/vnet`.
- `ctest` gives the native unit and integration tests a home.
- Caveats: upstream labels `CMakeLists.txt` "unmaintained", but its source
  lists currently match the Makefile file for file (checked: 175 files, the
  only difference is glad naming). It requires CMake 3.31; the setup script
  installs 3.31 from PyPI into a venv when the system one is older (do not
  lower `cmake_minimum_required`).
- The GNU Makefile is left untouched for now (no browser target, no vnet).
  Whether it should also get native vnet support is open question Q4.

**D2. Toolchain bootstrap is a script in the repo, not `/tmp` state.**
`stuff/emscripten/setup.sh` (idempotent; honours `EMSDK_DIR`, `DEPS_DIR`):
git-clones emsdk at the pinned revision and installs 6.0.13; `git clone
--depth 1 --branch release-3.4.2` of SDL into `$DEPS_DIR/SDL3`; ensures a
CMake >= 3.31 (pip venv in `$DEPS_DIR/cmake-venv` if needed); prints/writes an
env file exporting `EMCC_LOCAL_PORTS=sdl3=$DEPS_DIR/SDL3`. Default
`DEPS_DIR=<repo>/build-deps` (already git-ignored by `/build*/`).
In the development environment, point `EMSDK_DIR` at the already-installed
SDK to reuse it and its port cache (the coordinator supplies the path).

**D3. Game module = SIDE_MODULE, engine = `MAIN_MODULE=2` with an explicit
"game ABI" export list.** *Spike done, see section 5.*
- The game is already built with `-fvisibility=hidden`; as a side module it
  exports only `GetGameAPI`, so its 101 symbols that collide with the engine
  stay private (verified).
- `MAIN_MODULE=2` exports only what is listed. The list lives in
  `stuff/emscripten/game-abi.txt` (one `_symbol` per line, passed as
  `-sEXPORTED_FUNCTIONS=@file`): the C library functions a Quake II game
  module may import (baseq2 needs 33, including compiler-generated
  `siprintf`/`fiprintf`, `stat`, `__errno_location`). Seed it with the baseq2
  imports plus the rest of `<string.h>`, `<stdio.h>`, `<stdlib.h>`,
  `<math.h>`, `<ctype.h>`, `<time.h>` that are plausible for mods. A build
  step checks that `game.wasm`'s imports are a subset of the list and fails
  otherwise. A mod needing something else gets a clear `dlopen` error naming
  the symbol; the list grows on demand. (`MAIN_MODULE=1` would export all of
  libc and SDL; chunk C1 records its size cost for comparison only.)
- All modules use `-sSUPPORT_LONGJMP=wasm -fwasm-exceptions` (both this and
  the JS-based mode passed the spike; wasm mode avoids `invoke_*` overhead).
  Mods must be built with the same flags (documented in C8).
- Every object is `-fPIC` (`CMAKE_POSITION_INDEPENDENT_CODE ON`, including
  vnet); emcc builds a PIC variant of the SDL3 port automatically (verified).
- Name: `game.wasm`. Note that Emscripten's preload plugin precompiles only
  `*.so`; `game.wasm` is compiled synchronously at `dlopen`, which Chromium
  accepted for the 450 KB baseq2 module on the main thread. (If a large mod
  ever hits a browser limit on synchronous compilation, the loader can
  precompile it, or name it `game.so` so the preload plugin does.)
- Known behaviour: Emscripten never really unloads a module, so a game that is
  "unloaded" and loaded again keeps its globals (same as upstream's
  `USE_SANITIZER` builds with `RTLD_NODELETE`). Acceptable; document.
- Fallback if the side module ever proves unworkable: static link with a
  generated prefix-rename header for the 101 colliding game symbols.

**D4. Renderer: GLES3 only, linked statically into the main module.**
WebGL2 is the only GL in browsers; GL1, GL3, GLES1 and soft are not built for
Emscripten. Static linking needs the duplicate definitions resolved
(client ∩ GLES3 ≈ 150 globals): do NOT compile `common/shared/shared.c`,
`common/md4.c` and the unix `hunk.c` a second time for the renderer; guard
`refresh/files/common.c`'s `Sys_Error`/`Com_Printf`/`Com_DPrintf`/`Com_Error`
and `gl3_main.c`'s `vid_fullscreen`/`vid_gamma` definitions with a
`YQ2_STATIC_RENDERER` define (the client's own definitions are used; the
renderer still gets `ri.*` pointers via `GetRefAPI`); resolve the duplicate
`stb_image` (client `cl_image.c` and renderer `files/stb.c` both define the
implementation: either reuse one or prefix one with `#define stbi_` renames).
No `--allow-multiple-definition`. `VID_LoadRenderer` calls `GetRefAPI`
directly under `__EMSCRIPTEN__` and ignores `vid_renderer`.

**D5. Browser runtime model.**
- Data: `-datadir /q2`; `/q2/baseq2/` is MEMFS, filled before `main` by the
  loader (fetch from URLs in a deploy-time manifest, or files the user
  uploads, cached in IndexedDB so they are not re-uploaded). `game.wasm` is
  served next to the page and written to `/q2/baseq2/game.wasm` the same way.
- Persistent user data: `$HOME` is `/home/web_user`; mount IDBFS on
  `$HOME/.yq2` before `main` (`syncfs(true)` behind a run dependency), and
  sync out after config writes, save games, on `visibilitychange`→hidden,
  `pagehide` and quit (there is no clean shutdown in a browser). XDG off.
- Disabled under Emscripten: cURL, OpenAL (SDL audio is used), stdin console,
  signal handlers, the "running as root" check (Emscripten's `getuid()`
  returns 0, verified, so `unix/main.c` would exit immediately), master
  server heartbeats/queries, LAN broadcast.
- Memory: `ALLOW_MEMORY_GROWTH`, a moderate `INITIAL_MEMORY` (64 MB), and an
  explicit `STACK_SIZE` (Emscripten's default is 64 KB; Quake II has large
  stack buffers; start at 8 MB). Hunk: a malloc-based `Hunk_*` under
  `__EMSCRIPTEN__` (partial `munmap` is unsupported); hunk sizes derive from
  file sizes, so allocating `maxsize` and shrinking with `realloc` only when
  it returns the same pointer is fine.
- Main loop: rAF via `emscripten_set_main_loop`; `busywait`/`Sys_Nanosleep`
  skipped; `Sys_Quit`/`Sys_Error` stop the loop, flush IDBFS and show an
  overlay instead of `exit()`.

**D6. vnet driver lives in Quake's backend, behind the existing `NET_*` API.**
- New files: `src/backends/generic/net_frag.c` (+ header): pure fragmentation
  and reassembly, no vnet or engine dependency; `src/backends/generic/net_vnet.c`
  (+ header): owns the vnet context, sockets, rooms, cvars.
- Hooks in `src/backends/unix/network.c` (and mirrored in
  `src/backends/windows/network.c`): `NET_GetPacket`, `NET_SendPacket`,
  `NET_Config`, `NET_StringToAdr`, `NET_AdrToString`, `NET_CompareAdr`,
  `NET_CompareBaseAdr`, `NET_Sleep`, `NET_Shutdown` delegate to the driver
  for vnet addresses. Under `__EMSCRIPTEN__` `NET_OpenIP` opens no OS sockets
  (Emscripten's socket emulation would otherwise turn them into WebSockets).
- **New address type `NA_VNET`** appended to `netadrtype_t` (engine-internal;
  the game API never sees `netadr_t`). `ip[0..3]` holds 10.0.0.N, `port` the
  port (network order as everywhere else). This routes replies unambiguously
  (a real LAN 10.0.0.x is `NA_IP`) and lets a native server serve internet
  UDP players and a relay room at the same time. `NET_AdrToString` prints it
  as `10.0.0.N:port` so the userinfo `ip` key and the game's IP filters keep
  their format.
- Only `connect room:CODE` (case-insensitive, 6 symbols) produces an
  `NA_VNET` destination: `NET_StringToAdr` ensures a joining context for that
  room exists and returns `10.0.0.1:<port>` (`room:CODE:port` optional;
  default 27910). This works before the room is entered.

**D7. Room lifecycle.**
- Host: `NET_Config(true)` while a server is active (`Com_ServerState()`) and
  `maxclients > 1`, and a relay is configured → create a context with
  `room = NULL`, open the server socket on `port` (27910) and the client socket
  on 0. On READY print `Room code: K7M2QX` (console and stdout, a stable,
  greppable line), set read-only cvar `net_room`, and in the browser call a
  JS hook so the page can show a share link `?room=K7M2QX`. A second
  `NET_Config(true)` (map change) keeps the room. `NET_Config(false)` destroys
  the context (leaves the room). If `maxclients` exceeds the room's
  `max_members`, warn.
- Join: as in D6; `CL_CheckForResend` retries every 3 s, which covers the
  asynchronous connect. Sends while CONNECTING (`VNET_ENOTCONN`) are drops.
- Failure: show `vnet_strerror`. For a joining context whose state is FAILED
  with `ENOROOM`/`EROOMFULL`/`ELIMIT`, `NET_StringToAdr` returns false once,
  so the client prints "Bad server address" and stops retrying; transient
  failures (`ETIMEDOUT`, `ECONNREFUSED`, `ECLOSED`) recreate the context at
  most every 5 s. A host whose room fails (relay restart, 30 min idle close)
  recreates a room after 5 s and announces the new code.
- Polling: `vnet_poll` once per frame from a `NET_Frame`/first
  `NET_GetPacket` of the frame, in every state including menus; drain each
  socket to `VNET_EAGAIN`. `NET_Sleep` in `q2ded` uses `vnet_wait` when vnet
  is the only transport; in mixed mode cap the `select` timeout to 1 ms and
  poll vnet after it.
- Cvars: `net_relay` (browser: `ws(s)://host/vnet`; native: optional URL),
  `net_relay_udp` (native `host:port`; empty = vnet off natively),
  `net_relay_wt` and `net_relay_certhash` (dev WebTransport), `net_room`
  (read-only). Browser defaults come from the page (URL query or deploy
  config) via `+set`. A host name in `net_relay_udp` is resolved once when the
  context is created (blocking, like Quake's own `NET_StringToAdr`).
- No LAN broadcast in rooms: the LAN server list is replaced, in the browser,
  by a "room code" field in the Join Server menu (issues `connect room:CODE`).

**D8. Fragmentation shim wire format (every vnet datagram).**
```
byte 0 = (version << 4) | kind          version = 1
  kind 0  whole packet: bytes 1.. = the Quake packet (<= 1099 bytes)
  kind 1  fragment:     byte 1 = (index << 4) | count   (count 2, index 0..1)
                        bytes 2..3 = packet id (big-endian, per sending socket)
                        bytes 4.. = slice (<= 1096 bytes)
anything else: dropped and counted
```
Packets up to 1099 bytes go whole (1 byte overhead); 1100..1400 bytes go as
two fragments of near-equal size; > 2 × 1096 is rejected at send (cannot
happen, `MAX_MSGLEN` is 1400). Reassembly: a small fixed table per socket
(e.g. 16 slots) keyed by (source address, packet id), duplicate fragments
ignored, incomplete entries expire after 1 s or are evicted oldest-first;
the reassembled packet is copied into `net_message` (bounds-checked against
its `maxsize`). A lost fragment loses the packet, which Quake's netchan
already tolerates. All vnet-mode peers speak this format, which is why
vnet's plain UDP backend is not used to talk to stock servers (D6 keeps the
OS sockets for that).

**D9. No vnet changes.** Fragmentation above vnet is exactly what vnet's
`doco/relay-protocol.md` ("Future extensions") prescribes; RELAY_AUTO, the
wake hook and `vnet_wait` cover the rest. Defaults (8 members per room, 600
packets/s per member) fit: a server sends ~10-40 packets/s per client (x2
when fragmented), a client ~60/s.

**D10. Hidden tabs.** rAF stops in a hidden tab, so a browser *listen server*
would freeze its room. Under `__EMSCRIPTEN__`: vnet's `wake` callback sets a
flag and posts a `MessageChannel` message (not throttled like timers) that
runs one `Qcommon_Frame` when the page is hidden; a 1 Hz timer keeps vnet's
own timers alive; optionally a dedicated Worker ticker (worker timers are not
subject to the main thread's intensive throttling) keeps the server stepping
at its frame rate when no packets arrive. Rendering may be skipped while
hidden. A hidden *client* simply keeps its session (the relay keeps WS/WT
sessions alive) and catches up on return.

---

## 3. Chunks

Implementer tier: **advanced** = needs design judgement across subsystems or
hard-to-debug runtime behaviour; **standard** = well-specified, mostly
mechanical. Every chunk ends with the reviewer running the listed acceptance
commands. Paths below are relative to the repo root.

Order: C1 → C2 → C3; C4 → C5 → C6 → C7; C8 last. C4 and C5 are native-only
and may run in parallel with C2/C3 if CMakeLists.txt edits are merged with
care; C6 needs C2 and C5.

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

### C2. Runtime bring-up: main loop, platform layer, data loading, single player

- **Goal:** the demo runs in Chromium: boots to the menu, plays the attract
  demo, `map demo1` is playable (keyboard, mouse, sound may be rough), and
  `timedemo` works.
- **Files:** `src/common/frame.c` (`emscripten_set_main_loop`; elapsed time
  from `Sys_Microseconds`), `src/backends/unix/main.c` (skip root/euid check,
  stdin `fcntl`, signal handler under `__EMSCRIPTEN__`),
  `src/backends/unix/system.c` (`Sys_Quit`, `Sys_Error`: cancel loop, show
  overlay; `Sys_ConsoleInput` returns NULL; `Sys_GetBinaryDir`/home dir
  sane under Emscripten), `src/backends/generic/misc.c`, `src/common/filesystem.c`
  if needed, `src/server/sv_main.c` (no master heartbeats under Emscripten),
  new `stuff/emscripten/shell.html` + `stuff/emscripten/loader.js` (minimal:
  canvas, status text, fetch files listed in `files.json` into MEMFS with
  progress, then start with `Module.arguments` from the URL query,
  e.g. `?args=+map%20demo1`), `stuff/emscripten/test/` (Playwright tests and
  a tiny static HTTP server script that serves `build-web/release` plus a
  data directory).
- **Acceptance (with demo data from `fetch-demo-data.sh`):**
  1. `node stuff/emscripten/test/smoke.test.js` (Chromium headless, WebGL2
     available there) passes, asserting from the captured console:
     `GetGameAPI`/game load line printed for `baseq2/game.wasm`; no `Aborted`,
     no page errors; `timedemo 1` + `demo q2demo1.dm2` prints the
     "frames ... seconds ... fps" summary line (this also proves 1400-byte
     demo messages play back); after `+map demo1` for ~5 s a canvas screenshot
     is not uniform (non-black pixels > 10%).
  2. `Com_Error(ERR_DROP)` recovery: `map doesnotexist` prints the error and
     the loop keeps running (console still responds to a following command).
  3. `quit` stops the main loop and shows the quit overlay; no exceptions.
  4. Native `q2ded` build from C1 still builds and starts a map
     (`+map demo1`) when run as a non-root user (see section 4).
- **Tests:** Playwright smoke test; manual check by screenshot.
- **Depends on:** C1. **Risk:** high (first real run: WebGL2 shader/feature
  gaps in the GLES3 renderer, stack size, timing). **Tier:** advanced —
  open-ended runtime debugging across renderer, SDL and the main loop.

### C3. Browser UX and persistence

- **Goal:** usable as a game page: configs and saves survive reloads, users
  can supply their own data, input and audio behave.
- **Files:** `stuff/emscripten/loader.js`, `shell.html`, a small C helper
  `src/backends/emscripten/web.c` (or inside `system.c`) exposing
  `Sys_SyncPersistent()` (no-op natively) called after
  `CL_WriteConfiguration`/config writes and save-game writes; IDBFS mount in
  `preRun`; `src/client/input/sdl3.c` only if needed.
- **Scope:**
  - IDBFS on `$HOME/.yq2`, loaded before `main`, debounced sync-out after
    writes and on `visibilitychange`/`pagehide`/quit.
  - Data sources, in order: cached uploads in IndexedDB; the deploy's
    `files.json` URLs (demo pak, if the deployer hosts it, see Q2); a file
    picker / drag-and-drop accepting `.pak`/`.pkz` files or a whole
    `baseq2` folder (`webkitdirectory`), stored in IndexedDB. Clear message
    when no `pak0.pak` is present instead of a Quake `Sys_Error`.
  - Pointer lock on click (SDL relative mouse mode), Escape behaviour
    (browser consumes the first Escape to release the lock: make the menu
    reachable anyway, e.g. open the menu when the lock is lost while in game),
    suppress browser defaults for game keys (Tab, F1-F12 except F11/F5 as
    configured, Ctrl+key, Backspace, `'`), keep the canvas focused.
  - Audio: resume the AudioContext on the first user gesture (check what the
    SDL3 port already does; add a JS unlock otherwise).
  - Canvas resize / fullscreen button; `vid_fullscreen` maps to the
    Fullscreen API on a user gesture.
- **Acceptance:**
  1. Playwright: set a cvar with `CVAR_ARCHIVE` (e.g. `seta yq2test 42` /
     `writeconfig`), reload the page, the value is back.
  2. Playwright: `save test1` in `demo1`, reload, `load test1` succeeds.
  3. Playwright: with no hosted data, uploading `pak0.pak` through the file
     input boots the game; after reload it boots without uploading again.
  4. Playwright: synthetic `keydown` Tab/F1 does not move focus out of the
     canvas or trigger browser actions (`defaultPrevented`).
  5. Manual checklist in the PR notes: pointer lock, sound after first click,
     fullscreen.
- **Depends on:** C2. **Risk:** medium. **Tier:** standard — mostly page/JS
  and well-defined hooks.

### C4. vnet in the build, and the fragmentation shim with unit tests

- **Goal:** vnet is part of every CMake build; `net_frag.c` is complete and
  proven by native tests, including over vnet's loopback backend with
  impairment.
- **Files:** `CMakeLists.txt` (`FetchContent_Declare(vnet GIT_REPOSITORY
  https://github.com/VenKamikaze/vnet.git GIT_TAG v0.5.0)`, option
  `YQ2_VNET` default ON, link `vnet::vnet` into `quake2` and `q2ded`, option
  `YQ2_BUILD_TESTS` with `enable_testing()`), `src/backends/generic/net_frag.c`,
  `src/backends/generic/header/net_frag.h`, `tests/net/test_net_frag.c`,
  `tests/net/test_frag_vnet_loopback.c`.
- **Shim API (suggested):** `NETF_Encode(...)` producing 1 or 2 wire datagrams
  for a packet; `NETF_Decode(table, from, wire, len, out, outcap, now_ms)`
  returning a completed packet length, 0 for "incomplete/duplicate", or a
  negative drop reason; per-table counters (fragments, reassembled, expired,
  malformed, duplicates).
- **Acceptance:**
  1. `cmake -S . -B build-native -DYQ2_BUILD_CLIENT=OFF -DYQ2_BUILD_TESTS=ON
     && cmake --build build-native && ctest --test-dir build-native
     --output-on-failure` passes; `-DFETCHCONTENT_SOURCE_DIR_VNET=/home/user/vnet`
     works too.
  2. Unit tests cover: sizes 0, 1, 1099 (whole), 1100, 1400 (fragmented),
     > 2192 rejected; header byte values; out-of-order fragments; duplicate
     fragments and duplicate whole packets; interleaved ids from two sources
     with the same id; expiry; table eviction; malformed/unknown version and
     truncated headers dropped without reading out of bounds; id wrap at
     65535; reassembly into a buffer smaller than the packet rejected.
  3. Loopback test: 10 000 random-size packets (1..1400) between two vnet
     loopback contexts with `lat=30,jit=20,loss=5,dup=2,reorder=5,seed=N`;
     every delivered packet is byte-identical to one sent (checksum), none
     corrupted, delivery ratio within the expected bound for 2-fragment loss.
  4. Builds clean with `-Wall` (no new warnings in the new files); test under
     `-fsanitize=address,undefined` passes (a CMake preset or option).
  5. The Emscripten build (C1's `build.sh`) still links with vnet included.
- **Depends on:** C1 (CMake structure). **Risk:** low. **Tier:** standard —
  a self-contained, fully specified module with tests.

### C5. vnet net driver and Quake integration (native), room host/join

- **Goal:** native `q2ded` can host a relay room over relay-UDP and talk to
  vnet clients through the full Quake connectionless and netchan protocol,
  including fragmented packets; the OS-socket path is unchanged when no relay
  is configured.
- **Files:** `src/backends/generic/net_vnet.c` + header, `src/common/header/common.h`
  (`NA_VNET`), `src/backends/unix/network.c`, `src/backends/windows/network.c`
  (mirror; no MinGW here, so reviewed by reading), `src/common/frame.c` or
  `network.c` (per-frame poll), `src/server/sv_init.c` only if the
  host-room trigger needs `Com_ServerState()` context, `CMakeLists.txt`
  (test targets), `tests/net/q2probe.c` (a tiny native Quake protocol client
  built on the driver: joins a room, speaks OOB), `tests/net/relay_e2e.sh`
  (or a ctest driver script).
- **Scope:** D6, D7, D8 for native. Room code line on stdout. `NET_Sleep`
  with `vnet_wait`. `NET_Config(false)` destroys the context. Log vnet
  messages through `Com_DPrintf`. Counters visible via a `net_vnetstats`
  command.
- **Acceptance:**
  1. Without `net_relay_udp`, behaviour is byte-for-byte the old path:
     `q2ded +map demo1` opens UDP 27910 as before (reviewer checks
     `ss -lun`), and the driver is never created.
  2. `tests/net/relay_e2e.sh` (run by ctest when Go is found): builds the
     relay from the FetchContent source (`go build ./cmd/vnet-relay`), starts
     it on `127.0.0.1:0`, starts `q2ded +set net_relay_udp 127.0.0.1:<port>
     +set maxclients 4 +set deathmatch 1 +set rcon_password x +map demo1`
     (as a non-root user, demo data from `fetch-demo-data.sh`), reads the
     `Room code:` line, then runs `q2probe room:<code>` which must:
     (a) get a `challenge` reply to `getchallenge`; (b) get `client_connect`
     to a `connect` (real userinfo, qport); (c) get the full `rcon x cvarlist`
     output, which arrives as several ~1384-byte OOB packets, so every one is
     fragmented and must reassemble exactly (compare against a direct
     loopback/`cvarlist` dump or check structure); (d) send one >1100-byte
     OOB packet to the server and see the server's response proving it was
     reassembled. All within a timeout; the script exits non-zero otherwise.
  3. Same script with `VNET_IMPAIR="lat=40,jit=20,loss=3,dup=2,reorder=5,seed=1"`
     on the probe and `seed=2` on `q2ded`: challenge and connect still succeed
     (retries), no corrupted rcon output (partial loss is allowed).
  4. Failure handling: `connect room:ZZZZZZ` (no such room) makes the probe
     (and the client code path) stop with a message, not retry forever;
     killing the relay makes the host announce the failure and, after the
     relay restarts, a new room code.
  5. Mixed mode: with `net_relay_udp` set, a plain UDP `getchallenge` to
     `127.0.0.1:27910` (e.g. `printf '\xff\xff\xff\xffgetchallenge\n' | nc -u`)
     is still answered.
- **Tests:** ctest unit + e2e; manual review of the Windows mirror.
- **Depends on:** C4. **Risk:** high (protocol integration, address
  semantics, lifecycle across `NET_Config` calls). **Tier:** advanced — the
  core of the networking design, many interacting states.

### C6. Browser networking: RELAY_AUTO, room UI, cross-platform play

- **Goal:** browser clients join native or browser hosts through the relay;
  a browser listen server hosts a room.
- **Files:** `CMakeLists.txt` (vnet in the Emscripten target, already linked
  in C4; verify `websocket.js`), `src/backends/generic/net_vnet.c`
  (Emscripten specifics: RELAY_AUTO, `wake` hook scheduling a poll, 1 Hz
  timer poll, JS hook for room code/status), `src/backends/unix/network.c`
  (no OS sockets under Emscripten), `src/client/menu/menu.c` (Join Server:
  "room code" field; Start Network Server shows the room code once READY;
  hide LAN search under Emscripten), `stuff/emscripten/loader.js` /
  `shell.html` (relay URL from deploy config or `?relay=`; `?room=CODE` →
  `+connect room:CODE`; room code/share link display; connection status),
  `stuff/emscripten/test/net_*.test.js`.
- **Acceptance (local relay `-udp 127.0.0.1:0 -http 127.0.0.1:0`):**
  1. Native host, browser client: `q2ded` hosts `demo1` deathmatch as in C5;
     headless Chromium opens `?relay=ws://127.0.0.1:<http>/vnet&room=<code>`;
     test asserts the client reaches the game (`ca_active`, exposed through a
     console line or a `Module` status callback) and `q2ded` prints the
     player's "entered the game" line; the client stays connected for 20 s
     (no "Server disconnected"/timeout).
  2. Browser host, browser client: page A runs `+set maxclients 4 +set
     deathmatch 1 +map demo1`, its room code is read via the JS hook; page B
     joins with `?room=`; both see each other in `players` / score output.
  3. Browser client, native host with `VNET_IMPAIR` on `q2ded`
     (`lat=60,jit=20,loss=2,seed=3`): client still reaches the game and stays
     connected 20 s.
  4. `connect room:ZZZZZZ` in the browser shows "no such room" and returns to
     the menu.
  5. Optional if time allows: the same as 1 over WebTransport (`relay -wt
     127.0.0.1:0 -dev-cert`, hash passed via `net_relay_certhash`), asserting
     `st.transport == "relay-wt"` is logged.
- **Depends on:** C2, C5 (C3 for nicer UI, not required). **Risk:** high
  (async browser transports, timing, test orchestration of three processes).
  **Tier:** advanced — cross-process debugging and asynchronous lifecycle.

### C7. Hidden tabs and browser listen-server robustness

- **Goal:** a browser listen server keeps its room playable while its tab is
  hidden; a hidden client keeps its connection.
- **Files:** `src/common/frame.c` / Emscripten main-loop glue,
  `src/backends/generic/net_vnet.c` (wake → `MessageChannel` frame), a small
  worker script in `stuff/emscripten/`, `loader.js` (visibility handling),
  tests.
- **Scope:** D10. While hidden: frames are driven by network wake-ups and a
  worker ticker, rendering and audio mixing may be skipped, server frames
  continue; on visible again, rAF resumes without a time jump that would
  make the server run a burst of catch-up frames (clamp elapsed time as
  `Qcommon_Frame` expects).
- **Acceptance:**
  1. Playwright with headed Chromium under `xvfb-run` (real visibility):
     browser host + browser client as in C6.2; minimize the host window via
     CDP (`Browser.setWindowBounds` `windowState: "minimized"`), confirm
     `document.hidden` is true and rAF has stopped (counter), keep it hidden
     60 s while the client stays connected, the server's frame counter
     (exposed via a cvar/console line) advances at >= 80% of its nominal
     rate, and the client receives snapshots (its own frame/`cl.frame`
     sequence advances); restore and continue.
  2. Hidden *client* for 60 s (native host): no disconnect, resumes.
  3. No change in behaviour while visible (C2 smoke and C6 tests still pass).
- **Depends on:** C6. **Risk:** medium-high (browser throttling details).
  **Tier:** advanced — timing/throttling behaviour that is hard to test and
  reason about.

### C8. Documentation, deploy packaging, one-shot test runner

- **Goal:** a user can build, test, deploy and mod the browser port from the
  docs alone.
- **Files:** `doc/browser-port/README.md` (build: `setup.sh`, `build.sh`;
  data; deploy layout: `quake2.{html,js,wasm}`, `baseq2/game.wasm`,
  `files.json`, required MIME type `application/wasm`, which data may be
  hosted (Q2); relay deployment: pointer to vnet `relay/README.md`, ports,
  `wss://` behind a TLS proxy, WebTransport certificate; room usage; native
  `q2ded` hosting a room; building a mod `game.wasm` with the exact flags and
  `check-game-abi.sh`; known limitations: GLES3 only, no cURL downloads, no
  LAN browser, game module state persists across reloads, hidden-tab caveats),
  `doc/060_multiplayer.md` (short section on rooms), `doc/040_cvarlist.md`
  (new cvars), `stuff/emscripten/test-all.sh` (setup check, fetch data,
  native ctest, web build, all Playwright tests; non-zero on any failure),
  `stuff/emscripten/package.json` + lockfile for Playwright, `.gitignore`
  if needed.
- **Acceptance:**
  1. `stuff/emscripten/test-all.sh` runs green from a clean clone in this
     environment (with `EMSDK_DIR` pointing at the existing SDK).
  2. A reviewer following README.md from scratch (without reading the code)
     can produce a deploy directory and play the demo locally.
  3. No model names, machine-specific `/tmp` paths or secrets in the repo.
- **Depends on:** C1–C7. **Risk:** low. **Tier:** standard — writing and
  scripting against finished behaviour.

---

## 4. Testing resources and conventions

- **Demo data is downloadable here** (checked: HTTP 200, MD5 matches, the
  self-extracting ZIP unpacks with `unzip`). `fetch-demo-data.sh` downloads it
  into `$DEPS_DIR/q2demo/`, verifies both MD5s and extracts
  `baseq2/pak0.pak`, `baseq2/players/` and `license.txt`. Never commit the
  data. The id licence allows free electronic redistribution for
  non-commercial use only with the licence attached; tests serve it locally.
- **Root:** this environment runs as root and `unix/main.c` refuses to run as
  root, so native test scripts start `q2ded` with
  `setpriv --reuid=nobody --regid=nogroup --clear-groups` and a writable
  `HOME`. (Do not remove upstream's check.)
- **No native SDL here** (no `sdl3`/`sdl2` dev packages), so native tests use
  `q2ded`, `game.so` and the `q2probe` tool, not the native client. The
  browser covers the client side.
- **Browser:** Playwright + Chromium are installed (`require('playwright')`,
  `chromium.launch()`); headless Chromium has WebGL2. Headed runs for C7 use
  `xvfb-run` (installed). Serve files from a local HTTP server; avoid ports
  Chromium marks unsafe.
- **Relay:** Go is installed; `go build ./cmd/vnet-relay` in the vnet
  `relay/` directory; it prints a `LISTEN udp=... http=...` line to read the
  bound ports from.
- **Determinism:** give each process its own `VNET_IMPAIR` seed.

---

## 5. Spike results (throwaway code in the session scratchpad, not in this repo)

1. **Game as SIDE_MODULE (D3).** All 48 game sources compiled with
   `-fPIC -fvisibility=hidden`, linked with `-sSIDE_MODULE=1` → `game.wasm`
   450 KB, exporting only `GetGameAPI`, importing 33 libc symbols. A main
   module that deliberately defines `Com_Printf`, `maxclients`, `dedicated`
   and `com_token` loaded it with `dlopen` from MEMFS, called `GetGameAPI`
   (`apiversion` 3, `edict_size` 892) and `ge->Init()` (game printed through
   `gi.dprintf`, `num_edicts` 5, `max_edicts` 1024), and the engine's own
   colliding globals were untouched. A `gi.error` from inside the game that
   `longjmp`s back into the main module was caught, with both
   `SUPPORT_LONGJMP=emscripten` and `=wasm`. Passed in node and in headless
   Chromium (synchronous `dlopen` of the 450 KB module on the main thread).
   Variants: `MAIN_MODULE=2` linked against `game.wasm`, `MAIN_MODULE=2` with
   only `-sEXPORTED_FUNCTIONS=@list` (newline-separated file; the chosen
   design), and `MAIN_MODULE=1` (+520 KB on the tiny test program). Needs
   `ALLOW_MEMORY_GROWTH` (the default 16 MB aborted with OOM on `dlopen`).
2. **SDL3 port in PIC mode** builds and links with `MAIN_MODULE=2` using the
   local `EMCC_LOCAL_PORTS` clone.
3. **vnet in a MAIN_MODULE** (all `src/*.c`, `-lwebsocket.js`, RELAY_AUTO
   with a `ws://` URL) links (41 KB) and runs in Chromium: `vnet_create`
   succeeds, status CONNECTING, transport `relay-ws`; its `EM_JS`
   WebTransport glue is fine in a main module.
4. **`getuid()` is 0 under Emscripten** → the root check in `unix/main.c`
   must be skipped in browser builds.

---

## 6. Open questions for the user

- **Q1. Relay for the browser build.** Which relay should deployments use by
  default (a `wss://.../vnet` URL you operate, or always configured per
  deploy/URL)? Is a WebTransport endpoint with a public certificate planned,
  or is WebSocket-only acceptable to start?
- **Q2. Demo data hosting.** May the deployed page serve the id Quake II demo
  `pak0.pak` (non-commercial, with `license.txt` alongside), or must every
  user supply data (upload) themselves? The build and tests work either way.
- **Q3. Mods.** Should the official mission packs/mods (ctf, xatrix, rogue:
  separate yquake2 repositories) be built as `game.wasm` too, which would also
  harden `game-abi.txt`, or is baseq2 enough for now?
- **Q4. GNU Makefile.** Should native builds made with the (upstream-preferred)
  Makefile also get vnet/relay support (`WITH_VNET=yes`, vendored sources per
  vnet's "Vendoring without CMake"), or is CMake the only vnet-enabled native
  build?
- **Q5. Priorities.** Is a browser *listen server* (C7) as important as
  browser clients joining native `q2ded` hosts? If not, C7 can be deferred.
