# Code facts

How the browser port and the vnet networking work, as built. `PLAN.md` has the history and the reasons; this is the
reference for someone reading the code. Paths are relative to the repository root.

## Files

| Where | What |
|---|---|
| `web/` | the page: `index.html`, `page.css`, `page.js` (start-up, data into the game, sync of saved files, the status line, test hooks), `lobby.js` (host and join, room panel, plain messages), `data.js` + `dataui.js` + `gamedata.js` (the data pipeline and its panel), `mods.js` (the consent dialog), `ticker.js` (the hidden-tab worker), `config.js` (deployed settings) |
| `src/backends/emscripten/web.c` | the page interface: hidden-tab driver, draw gate, status for the page, the import check and the consent gate of game modules, environment |
| `src/backends/generic/net_vnet.c`, `header/net_vnet.h` | the vnet driver: contexts, rooms, addresses, cvars, `net_status`, the status API `NETV_GetStatus` |
| `src/backends/generic/net_frag.c`, `header/net_frag.h` | the fragmentation shim (pure; unit tested) |
| `src/backends/unix/network.c`, `windows/network.c` | the hooks into `NET_*` (`NA_VNET`); under Emscripten no OS sockets |
| `src/common/frame.c` | `Sys_WebFrame` (the one per-frame entry point in the browser), `NET_Frame()` after the command buffer |
| `src/common/sha256.c`, `md5.c`, `filesystem.c` | the tables and checks that tell id's paks (`FS_LastFileFromIdPak`) |
| `src/server/sv_send.c`, `sv_user.c`, `sv_conless.c` | the reliable backlog per client; downloads and their refusals; the repeated-connect answer |
| `ext/vnet/` | the vnet library and the Go relay (submodule, unchanged) |
| `scripts/` | `setup*.sh`, `build-*.sh`, `fetch-*.sh`, `serve-wasm.sh`, `run-headless.sh`, `check-game-abi.sh` + `game-abi.txt`, `package-release.sh`, `test-*.sh` |
| `tests/` | `net/` (shell, C probe), `web/` (Playwright), `deploy/` (the deployment test), `addons/`, `tools/` |
| `patches/addons/` | the patches applied to the fetched addon sources (co-op spawn, no `GetGameAPI` function-table entry) |

## Build and modules

- The engine is one `MAIN_MODULE=2` wasm (client, server, common, GLES3 renderer linked statically, SDL3 port, vnet);
  each game is a `SIDE_MODULE` `game.wasm` loaded with `dlopen` from the in-memory file system. The main module exports
  an explicit "game ABI" (`scripts/game-abi.txt`, about 170 symbols); `check-game-abi.sh` fails a module that imports
  anything else, `GOT.mem` data included. No `setjmp`/`longjmp` in game modules (the engine's `gi.error` longjmp works).
- Emscripten never unloads a module: a game loaded twice keeps its globals.
- Flags: `ALLOW_MEMORY_GROWTH`, 64 MB initial memory, 8 MB stack, dlmalloc (the hunk shrinks with `realloc`), wasm
  exceptions, no threads (no COOP/COEP needed). No ASYNCIFY: the loop is `emscripten_set_main_loop` (rAF).
- `getuid()` is 0 under Emscripten, so the root check is skipped; cURL, OpenAL, the stdin console, signal handlers and
  master-server traffic are off. `vid_renderer` is ignored (only `gles3`).
- Data directory `/q2` (in-memory, filled from the page's store before `main`), home `/home/web_user/.yq2` (IDBFS,
  loaded before `main`, synced after config and save writes, on `visibilitychange`, `pagehide` and quit).

## The main loop

`Qcommon_Mainloop` hands `Sys_WebFrame()` to `emscripten_set_main_loop(…, 0, 1)` (animation frames). `Sys_WebFrame`
computes the elapsed time (clamped to 250 ms), sets `curtime` and calls `Qcommon_Frame`; SDL's swap-interval timing is
put back to rAF each frame (`r_vsync` has no effect in a browser). A refresh rate of 0 counts as unknown (`vid_maxfps`
applies). `Qcommon_Frame` keeps the sub-millisecond remainders of the server and client clocks (a listen server had run
4 % slow).

## Rooms, addresses and the driver

- Hosting is decided every frame: wanted while a network game is configured, a relay is set, a server runs and
  `maxclients` exceeds 1 (a listen server) or 0 (`q2ded`). A map change keeps the room; `NET_Config(false)` leaves it.
  The host's socket is the `port` cvar (27910); the host is `10.0.0.1`.
- Joining: `connect room:CODE` (case-insensitive; the browser build and the page also take a bare six-symbol code).
  The alphabet is vnet's (A–Z and 2–9 without I, O; digits 0 and 1 are not used). A joiner gives up on any failure; only
  the host retries (5 s, doubling to 60 s). Packets sent while joining are held (up to 8), not dropped.
- `NA_VNET` addresses keep the member's `10.0.0.N` in `ip`, the port, the room code in `ipx[0..5]` and a generation
  in `scope_id`; strings are `room:CODE`, `room:CODE:PORT`, `room:CODE/A.B.C.D:PORT`.
- One context per `netsrc` (server hosts, client joins), backend `VNET_BACKEND_RELAY_AUTO` (WebTransport, then
  WebSocket in a browser; UDP natively). Datagrams from `10.0.0.254/255` are ignored.
- A joiner's socket gets a random port (so a player that vanished and a new one never share an address and port);
  a repeated `connect` with the same address, qport and challenge is answered again at once.
- `NET_Sleep` uses `vnet_wait` when vnet is the only transport; with a UDP socket and a host room together it sleeps at
  most 2 ms.

## The fragmentation shim (wire format)

Quake II packets are up to 1400 bytes; vnet datagrams carry 1100. Each datagram starts with
`byte 0 = (version << 4) | kind` (version 1):

```
kind 0  whole packet: bytes 1.. = the packet (<= 1099 bytes)
kind 1  fragment:     byte 1 = (index << 4) | count   (count 2, index 0..1)
                      bytes 2..3 = packet id (big-endian, per sending socket)
                      bytes 4.. = slice (<= 1096 bytes)
anything else: dropped and counted
```

Reassembly: 32 slots per socket keyed by (source, id), 1 s expiry, duplicates ignored, bounds-checked copy.
`NETF_Decode` returns a length, `NETF_PENDING`, `NETF_DUPLICATE`, or a drop reason (`NETF_IsDrop`).

## Relay settings (cvars and environment)

| Name | Natively | In the browser |
|---|---|---|
| `net_relay_udp` | `host:port` of the relay's UDP address; `CVAR_ARCHIVE`; a server hosts a room with `maxclients` above 1 (a dedicated server also with 1) | read-only, always empty |
| `net_relay` | used as the UDP `host:port` when `net_relay_udp` is empty and the value has no `://` (`net_vnet.c`, `NETV_RelayName`) | read-only display of the page's relay |
| `net_relay_wt` | WebTransport URL (browser only) | read-only; empty with a `config.js` relay (vnet derives the WebTransport URL from the `wss://` one), set only by test-mode `relay_wt=` |
| `net_relay_certhash` | development certificate hash (browser) | read-only display |
| `net_room` | read-only: the room code while a room is ready | the same |

All are empty by default; nothing in the code names a relay. In the browser the page passes the relay in the
environment (`Q2_NET_RELAY`, `Q2_NET_RELAY_WT`, `Q2_NET_RELAY_CERTHASH`), `NETV_Init` copies it once, and the game reads only
the copies: no console command, command line or config can change it. `net_status` prints the relay, both rooms,
the last failure, the next retry and the counters. `VNET_IMPAIR` (an environment variable) imitates a bad network in
tests.

## Hidden tabs

A hidden page gets no animation frames and one timer tick a second (a minute, after five minutes). While
`document.hidden` and a network game (or a pending request, 30 s) is on, a pass is a full `Sys_WebFrame` with the
drawing skipped (`Sys_WebDraw`), started by any of: the wake posted from vnet's `wake` hook (a `MessageChannel`
message, coalesced), a worker ticking every 50 ms (`web/ticker.js`, or the same code from a `blob:` URL if the
site's policy refuses the file), or a 250 ms timer chain. Sound is off in hidden passes. A hidden single-player game
pauses. A page frozen for 3 s or more says so after the thaw. `window.q2Test.hidden` (test mode) keeps the counters.

## The page's state

`window.q2State` (`loading`, `ready`, `needdata`, `running`, `ended`, `error`), `window.q2Out` (the game's output),
`window.q2Net` (the network status as the game last reported it: role, room code, players, transport, the plain
reason a game ended), `window.q2Exit`. `window.q2Test` and the `?test=1` hooks (`args=`, `files=`, `relay=`,
`relay_wt=`, `relay_cert=`, `impair=`, `persist=0`, `nolock=1`, `audio=dummy`, `fast=1`, `ticker=`, …) exist only on a
page served from a loopback host name, or with `testMode: true`. The engine's endings have fixed reason words
(`web.c` `endedReason`), which `lobby.js` turns into one sentence each; nothing a host or player writes chooses them.

## Game data

- Store: IndexedDB database `yq2-data` (memory fallback), written by `web/data.js`; the demo archive and uploads go through
  the same checks (`web/gamedata.js`: names, sizes, SHA-256, MD5, content markers).
- **Hosts refuse id's data to relay players** (`SV_BeginDownload_f`, `FS_LastFileFromIdPak`): a pack whose SHA-256 is in
  `fs_id_hashes` (demo pak0, 3.20 pak1, pak2, ctf pak0), whose MD5 is in `fs_id_md5` (the sums of
  `doc/020_installation.md` and the demo's), or with an id name in an id game directory (`fs_id_names`); a pack that cannot
  be read counts as id's. Hashing is lazy, once per pak (about a second for a retail pak0, in the frame that asks).
  `video/` and `music/` are never sent to relay players; in a browser loose files of the official game directories are
  not sent either, a mod's loose files are. Program code (`.wasm`, `.so`, `.dll`, `.dylib` among the dot-separated
  parts of a name, any case, any folder) is never sent to relay players, nor are names a Windows host would read as
  another file (trailing dot or space, empty part, `~`). Plain UDP players get what they always got.
- `sv_send.c`: all reliable data for a client goes through `SV_ClientReliableWrite`; what does not fit the 1384-byte
  `netchan.message` waits in a per-client backlog (up to 64 KB) instead of dropping the client ("overflowed"). Applies
  to every server, native included.

## Game modules in the browser

`Sys_GetGameAPI` reads the module once into memory, hashes it (SHA-256), checks those bytes (size from 8 bytes to 8 MB;
imports only from `game-abi.txt` plus the linker's five; exactly one `dylink.0` section, first, with only memory,
export and import info and the `wasm32` target: no needed libraries), requires that the hash is one of the site's
modules (`Module.q2OfficialGames`, recorded by `page.js`) or one the player allowed (`Module.q2TrustedGames`, from the
consent dialog; stored in `localStorage` as `yq2-allowed-games`), writes the same bytes to `/q2games/<sha256>.wasm`
and `dlopen`s that. A mod's code is refused when the command came from a server on another computer
(`cmd_text_remote`). A side module shares the engine's memory: the import restriction is hygiene, not a sandbox, and the
dialog says so.

## Addons

`scripts/fetch-addons.sh` pins ctf (`CTF_1_13`), xatrix (`XATRIX_2_17`) and rogue (`ROGUE_2_16`) by commit
(`a0d8b167…`, `d368a5eb…`, `9ebe99cc…`), applies `patches/addons/*.patch`, and keeps a stamp of the whole tree so a
second run does nothing. CMake builds each as `release/<name>/game.wasm` with baseq2's flags; natively
`scripts/build-native.sh --addons` uses each addon's own Makefile.

## Protocol and versions

`PROTOCOL_VERSION` is 34 (`src/common/header/common.h`, Quake II's own). A host refuses a joiner of another protocol. The
vnet relay protocol is `ext/vnet/doco/relay-protocol.md`. The fragmentation shim has its own version nibble (1).
Players of one game need the same data and, to be safe, the same source commit (`MANIFEST.txt` of a site names it).
