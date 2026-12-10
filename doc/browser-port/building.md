# Building, running and testing

Everything here was run in the development container (Linux x86_64, root, no display; Chromium and Playwright
preinstalled). Windows is cross-compiled there with MinGW-w64 and run under Wine; it was not run on Windows itself.

## Get the sources

```bash
git clone --recurse-submodules <this repository> && cd yquake2-browser
# or, in an existing clone: git submodule update --init
```

`ext/vnet` is a submodule (the vnet library and its relay, at the tag `v0.5.0`); nothing in it is changed. The
Makefile build refuses to start without it and says so.

## The native build (Makefile: the primary one)

```bash
scripts/setup.sh                 # packages (apt or pacman): compiler, SDL, OpenGL, OpenAL, cURL, unzip, util-linux
scripts/build-native.sh          # release/quake2, release/q2ded, release/baseq2/game.so, the renderers
scripts/build-native.sh --server # only q2ded and the game (no SDL needed)
scripts/build-native.sh --addons # also ctf, xatrix and rogue (fetched, built with their own Makefiles into release/<name>/game.so)
make WITH_VNET=no                # the same without vnet (the default is WITH_VNET=yes; ext/vnet must be checked out otherwise)
```

SDL 3 is used where `pkg-config sdl3` finds it, else SDL 2 (`WITH_SDL3=no`, which the script adds). `JOBS` sets the
parallel jobs. The Makefile compiles all of `ext/vnet/src/*.c` with vnet's own flags (`-std=c11
-D_POSIX_C_SOURCE=200809L`), once, and links them into `quake2` and `q2ded`.

Quake II refuses to run as root; the test scripts start it with `setpriv` as `nobody` and a writable `HOME`
(`scripts/run-headless.sh` does the same for a server run: `scripts/run-headless.sh +map demo1`).

Join an online game with the native game: `release/quake2 +set net_relay_udp HOST:PORT +connect room:CODE`
(`playing-online.md`).

## The CMake build

CMake builds the browser version, and also configures natively (`YQ2_WITH_VNET`, default ON; `YQ2_BUILD_TESTS` for
`ctest`; `-DYQ2_BUILD_CLIENT=OFF` for a server-only configure that needs no SDL, OpenGL or cURL). It needs CMake 3.31
(`cmake_minimum_required`); `scripts/setup-emsdk.sh` puts a recent one into `build-deps/cmake-venv/` when the system's is
older:

```bash
build-deps/cmake-venv/bin/cmake -S . -B /tmp/q2-cmake -DYQ2_BUILD_CLIENT=OFF && cmake --build /tmp/q2-cmake -j4
ctest --test-dir /tmp/q2-cmake        # net_frag and frag_vnet_loopback_1..4
```

## The Windows build (MinGW-w64, cross-compiled on Linux)

```bash
apt-get install mingw-w64 cmake pkg-config   # Arch: pacman -S mingw-w64-gcc cmake pkgconf
scripts/build-windows.sh                     # build-windows/x86_64-w64-mingw32/vnet/release/, its zip and source tarball
scripts/build-windows.sh --both --addons     # also WITH_VNET=no (.../novnet/, ...-novnet.zip) and ctf, xatrix, rogue
scripts/build-windows.sh --server            # only q2ded.exe and baseq2/game.dll (no SDL needed)
scripts/build-windows.sh --dev               # a zip from a working tree with uncommitted changes (named "-dev")
```

Everything goes under `OUT_DIR` (default `build-windows/<chost>`, e.g. `build-windows/x86_64-w64-mingw32/`, so 32
and 64 bit never share objects) and the dependencies under `DEPS_DIR` (default `build-deps/`); both are git-ignored
and made absolute (`realpath -m`), so relative values work. What the script does (`--help` lists the options):

- **SDL 3** at the tag `release-3.4.2` (the browser build's): the checkout in `build-deps/SDL3` (shared with
  `setup-emsdk.sh`; cloned with git when missing), whose commit must be `683181b47cfabd293e3ea409f838915b8297a4fd`
  (the script stops otherwise, so a moved tag is noticed), cross-built once with SDL's own
  `build-scripts/cmake-toolchain-mingw64-x86_64.cmake` into `build-deps/windows/sdl3-x86_64-w64-mingw32/`.
- **The engine** with the Makefile, as upstream builds it with MinGW, from a tree of links (to `Makefile`, `src`,
  `ext`, `stuff`) in `OUT_DIR/vnet/` (and `novnet/`), so make's `build/` and `release/` there never touch the Linux
  build's. By hand, from the repository's top directory (the paths must be absolute, as make runs in the link tree):
  ```bash
  out=$PWD/build-windows/x86_64-w64-mingw32/vnet && mkdir -p "$out"
  for f in Makefile src ext stuff; do ln -sfn "$PWD/$f" "$out/$f"; done
  env -C "$out" INCLUDE= LDFLAGS= PKG_CONFIG_LIBDIR=$PWD/build-deps/windows/sdl3-x86_64-w64-mingw32/lib/pkgconfig \
      make YQ2_OSTYPE=Windows MINGW_CHOST=x86_64-w64-mingw32 CC=x86_64-w64-mingw32-gcc \
      WINDRES=x86_64-w64-mingw32-windres PKG_CONFIG=pkg-config WITH_CURL=no WITH_OPENAL=no WITH_VNET=yes \
      config client server game ref_gl1 ref_gl3 ref_gles3 ref_soft
  ```
  `INCLUDE` and `LDFLAGS` are emptied because the Makefile's Windows defaults (`-I/usr/include`, `-L/usr/lib`) are
  MSYS2's and would pull the Linux headers in. The Makefile got two small changes for this: `WINDRES` (the resource
  compiler of the icon, was a fixed `windres`) and its GCC version check, which now strips a suffix such as Debian's
  `13-win32` before comparing, so the shell no longer prints `Illegal number`. That only silences the error: the
  check still takes GCC 13 for older than 8.0 (`-dumpversion` says `13`, and `13 -ge 80000` is false), as upstream's
  Makefile does with Linux's GCC, so the flags it guards (`-Wno-format-truncation -Wno-format-overflow`) are left out,
  here as there; the build is warning-free without them.
- **cURL and OpenAL are off** (`WITH_CURL=no`: no HTTP downloads, files come from the game server as in the original;
  `WITH_OPENAL=no`: sound through SDL). Both are optional; on Windows the engine would load their DLLs at run time and
  need only their headers to build (a compile of the client with both on, using the Linux packages' headers, was clean,
  but nothing ships or tests them).
- **The addons** (`--addons`): `scripts/fetch-addons.sh`, then each addon's own Makefile in `OUT_DIR/addons/NAME/`;
  the `game.dll` is copied into `ctf/`, `xatrix/`, `rogue/` of each build.
- **The zip** in `OUT_DIR/dist/`: `quake2.exe` (the launcher), `yquake2.exe`, `q2ded.exe`, the four renderers,
  `baseq2/game.dll` (and the addons' only when `--addons` was given in the same run), `SDL3.dll`, `LICENSE`,
  `LICENSE.SDL3.txt` (zlib), `LICENSE.vnet` (MIT; not in the `-novnet` zip), `README.txt` (what it is, where the game
  data goes, how rooms work, where its source is) and `SHA256SUMS`, with a `.sha256` next to it. No game data: a
  `.pak`/`.pkz` name or a pak's or zip's header stops the script. Entry names are sorted and their time stamps are
  `SOURCE_DATE_EPOCH` (the commit's time), but the programs themselves carry their link time, so two builds differ.
- **The source** (the GPL's corresponding source), `OUT_DIR/dist/yquake2-windows-VERSION-src.tar.gz` (+ `.sha256`),
  written next to the zips: `git archive HEAD` of this repository, `ext/vnet`'s sources at the submodule's commit, and
  with `--addons` the addons' patched trees (`addons/NAME/`, as built). The zips' `README.txt` names the tarball and
  the commits; set `SOURCE_URL` (empty by default; never a built-in address) to also print where it is published,
  and publish the tarball there with the zip. A tree with uncommitted changes (here or in `ext/vnet`) is refused
  unless `--dev` is given; a `--dev` build is `VERSION-dev` in every name, says "DEV BUILD" in `README.txt`, and its
  tarball holds the working tree's files (tracked and untracked, not ignored) instead of `HEAD`.
- **Offline**: when SDL or the addons are missing and cannot be fetched, the script prints `SKIPPED build-windows.sh:
  ...` and exits 77, which `test-all.sh` shows as a skip; with the dependencies present, a failed build is a failure.

`MINGW_CHOST=i686-w64-mingw32` builds 32-bit Windows instead (built once, clean, not run). Other environment: `JOBS`,
`DEPS_DIR`, `SDL3_DIR`, `OUT_DIR`, `VERSION`, `SOURCE_URL`; make arguments after `--`.

**Run-time DLLs.** The programs need `SDL3.dll` (in the zip; not `q2ded.exe` or the game modules) and Windows' own
DLLs only: `KERNEL32`, `USER32`, `SHELL32`, `WINMM`, `WS2_32`, `msvcrt`, `OPENGL32` (`ref_gl1.dll`), and for
`SDL3.dll` also `ADVAPI32`, `GDI32`, `IMM32`, `OLEAUT32`, `ole32`, `SETUPAPI`, `VERSION`. libgcc is linked statically
(`-static-libgcc`) and Ubuntu's default MinGW compiler (the win32 thread model) needs no `libwinpthread-1.dll`; checked
with `x86_64-w64-mingw32-objdump -p`.

**CMake** builds Windows too (CMake 3.31, as for the rest: `build-deps/cmake-venv/bin/cmake` where the system's is
older; with and without `YQ2_WITH_VNET`, clean):

```bash
cmake -S . -B build-windows/cmake -DCMAKE_TOOLCHAIN_FILE=$PWD/build-deps/SDL3/build-scripts/cmake-toolchain-mingw64-x86_64.cmake \
    -DCMAKE_PREFIX_PATH=$PWD/build-deps/windows/sdl3-x86_64-w64-mingw32 -DCURL_SUPPORT=OFF -DOPENAL_SUPPORT=OFF \
    -DCMAKE_CROSSCOMPILING_EMULATOR=wine
cmake --build build-windows/cmake -j4 && ctest --test-dir build-windows/cmake   # the unit tests run under Wine
```

**Tested, under Wine 9.0** (Ubuntu's `wine64`; `tests/net/test-windows.sh`, the `windows` step of `test-all.sh`): the
networking unit tests (shim, SHA-256, MD5, the shim over vnet's loopback, built with `-Wall -Wextra -Werror`);
`q2ded.exe` on `demo1` joined by the Linux `q2probe` over UDP and through a local relay room (challenge, connect,
configstrings, baselines, the first frame, a 1304-byte rcon packet sent as two fragments and put together by the
Windows server), and ending cleanly on `rcon quit` (status 0); the `WITH_VNET=no` build; `ctf`, `xatrix` and `rogue`'s
`game.dll` starting and spawning `demo1`; `yquake2.exe` (SDL 3, software renderer, no sound, under Xvfb) joining a room
of the Linux `q2ded` with `connect room:CODE`. By hand: `ref_gl1.dll` and `ref_gl3.dll` load `demo1` under Wine and
Xvfb (Mesa's llvmpipe); `ref_gles3.dll` does not start there (no OpenGL ES under Wine; on Windows it needs an
EGL/GLES driver such as ANGLE, as upstream's), and the client falls back to `ref_gl1.dll`.

**Not tested:** Windows itself (10/11), real GPUs, sound, the `quake2.exe` launcher, the firewall prompt, a Windows
host reached over a real network, the native menus on Windows, the 32-bit build at run time, cURL and OpenAL builds.
Under Wine `q2ded.exe` prints `NET_IPSocket ERROR: getaddrinfo: Host not found.` for its IPv6 socket (upstream
asks for the passive address `::/128`, which Wine does not take); IPv4 is unaffected.

**Wine notes.** Windows' `q2ded.exe` reads its console and stops (`Error getting # of console events`) when it has
none, so the test starts it on a pseudo terminal (`script`) and reads its `qconsole.log` (`+set logfile 2`). Wine 9.0's
`wineserver` aborts (`free(): invalid pointer`) when `/run/user/UID` is missing, as in containers without a login
session; the test creates `/run/user/0` when it runs as root (and says so) and skips otherwise. It uses a Wine prefix
of its own, stops its `wineserver` (`wineserver -k`) at the end and removes the server's socket directory
(`/run/user/UID/wine/server-*`). The client case restarts that `wineserver` first: a `wineserver` started by the
earlier cases without `DISPLAY` made the client's window fail now and then. The build is taken from `WIN_DIR`
(default `build-windows/x86_64-w64-mingw32`).

## The browser build

```bash
scripts/setup-emsdk.sh           # once: Emscripten 6.0.13 (emsdk, pinned revision), SDL 3 (tag release-3.4.2), CMake 3.31 into build-deps/
scripts/build-wasm.sh            # build-web/release/
scripts/build-wasm.sh clean      # remove build-web/
```

Environment for `setup-emsdk.sh`: `DEPS_DIR` (default `build-deps/`), `EMSDK_DIR` (an installed emsdk with the pinned
version active is reused as it is; one without it is refused unless the script made it), `SDL3_DIR` (an existing
checkout of the tag). Only git, PyPI and the Emscripten binary host are contacted, never GitHub archive downloads. It
writes `build-deps/env.sh`, which `build-wasm.sh` sources.

`build-wasm.sh` environment: `NO_ADDONS=1` (baseq2 only; skips fetching the addon sources and removes any stale addon
module from the output), `BUILD_DIR`, `JOBS`; extra arguments go to CMake. Unless `NO_ADDONS=1` it first runs
`scripts/fetch-addons.sh`, which fetches ctf, xatrix and rogue with git at the pinned commits, applies
`patches/addons/*.patch`, and does nothing at all when the checkouts are already right. Each game module is checked
by `scripts/check-game-abi.sh` as a build step.

Output in `build-web/release/`: `quake2.js`, `quake2.wasm`, `baseq2/game.wasm`, `{ctf,xatrix,rogue}/game.wasm`, and the
page copied from `web/` (`index.html`, `page.js`, `page.css`, `config.js`, `lobby.js`, `data.js`, `dataui.js`,
`gamedata.js`, `mods.js`, `ticker.js`). `build-web/test/` holds the game-load test program.

Run it:

```bash
scripts/fetch-test-data.sh       # the demo, verified, into testdata/ (never committed)
scripts/serve-wasm.sh [PORT]     # http://127.0.0.1:8000/ (tests/tools/serve.js; WASM_DIR=DIR serves another build)
```

`serve-wasm.sh` mounts `testdata/` next to the page, which is a test convenience: a real site is
`deploy.md`. The default `config.js` names the demo archive, so a page served from the build directory shows the
data panel until `scripts/fetch-demo-for-deploy.sh build-web/release` has put the archive and `license.txt` there; or open
`http://127.0.0.1:8000/?test=1&files=baseq2/pak0.pak` to take the demo's pak0 from `testdata/` directly (test mode works on
loopback addresses only).

### The relay

```bash
scripts/build-relay.sh                  # build/relay/vnet-relay (Go 1.24 or later; --out FILE for another place)
build/relay/vnet-relay -udp 127.0.0.1:7777 -http 127.0.0.1:8080 -origins 127.0.0.1:8000 -v
```

Then `?test=1&relay=ws://127.0.0.1:8080/vnet` on the loopback page (when `config.js` names no relay) turns online play on
for a trial. `deploy.md` covers a real relay.

### The release package

```bash
scripts/package-release.sh [--with-demo | --demo-exe FILE] [--version NAME] [--out DIR] [--build-dir DIR]
```

A reproducible tarball of the static site with a manifest and checksums; no game data without `--with-demo`. See
`deploy.md`, section 1.

## Playwright

The browser tests use the Playwright version pinned in `package.json` (and `package-lock.json`): `npm ci
--ignore-scripts` in the repository root installs exactly that into `node_modules/` (git-ignored); Node finds it before
a global copy. The tests load it through `tests/tools/playwright.js`, which stops with a message when the version
found differs (`PW_ANY_VERSION=1` skips the check). The browser binaries are the preinstalled ones
(`PLAYWRIGHT_BROWSERS_PATH`): never run `playwright install`.

## Tests

Run all of them with `scripts/test-all.sh` (options: `--skip-slow`, `--skip-browser`, `--no-build`, `--only REGEX`,
`--fail-fast`, `--list`, `--verbose`; one line per step, a summary, status 0 only if all passed; logs in
`build/test-all/`; it also fails when a relay, server, client or browser process is left running). Without
`--no-build` it first runs the incremental builds the chosen tests need. Each test below is also run by itself. They need
UDP port 27910 free and run one at a time.

| Test | Command | What it shows | Time |
|---|---|---|---|
| unit | `scripts/test-native-unit.sh [--plain\|--asan]` | the fragmentation shim, SHA-256 and MD5, the shim over vnet's loopback with impairment (seeds `SEEDS`), the addons' co-op spawn (when fetched), the addon fetch script | 10 s |
| abi | `scripts/check-game-abi.sh [game.wasm]` | a game module imports only what the engine exports (`scripts/game-abi.txt`) | 1 s |
| net-relay | `tests/net/test-relay.sh [--only RE]` | `q2ded` and a probe client through a local relay: no relay, rooms, impairment, lost connect, vanished players, download rules (folder names ignoring case), rejoin, loading players; the native client under Xvfb | 1 min |
| net-errors | `tests/net/test-relay-errors.sh` | every way a room fails ends with its message | 1 min |
| windows | `tests/net/test-windows.sh [--only RE]` | the MinGW-w64 build under Wine: unit tests, `q2ded.exe` over UDP and in a relay room, the addons, the client joining a room; **skipped, not passed, without MinGW-w64 or Wine**, and its build step (`build-windows.sh --both --addons --no-zip`) is skipped when offline without SDL or the addons | 45 s |
| web-smoke | `node tests/web/smoke.js` | the page and the engine: the demo's timedemo, the game module, pacing, a map, quit, a fatal error (`SMOKE_SABOTAGE=blank\|noquit`) | 1 min |
| web-gameload | `node tests/web/gameload.js` | the game module loads and runs in node and Chromium | 5 s |
| web-missing-import | `tests/web/missing-import.sh` | a game module needing an unexported function is refused with its name (builds a variant) | 2 min |
| web-gamedata-table | `node tests/web/gamedata-table.js` | `web/gamedata.js`, `web/config.js` and the fetch script agree on sizes and hashes | 1 s |
| web-data | `node tests/web/data.js [scenario]` | the demo download, checks, cache, upload of retail-like files, errors in plain words | 1 min |
| web-datalink | `node tests/web/datalink.js [scenario]` | `?data=URL` links: same site only, no redirects, placement like an upload, no refetch on reload, errors in words, consent for a mod's code | 2 min |
| web-persist | `node tests/web/persist.js` | saved settings and games survive a reload (`PERSIST_SABOTAGE=nosync`) | 2 min |
| web-keys | `node tests/web/keys.js` | keys and the pointer (`KEYS_SABOTAGE=nokeys\|noescape`) | 20 s |
| web-point320 | `node tests/web/point320.js` | the 3.20 point release dropped on the page: whole-file check, only the allowed paks kept | 30 s |
| web-mods | `node tests/web/mods.js` | custom game modules: upload rules, the consent dialog, the engine's gate, hosting a mod | 1 min |
| web-lobby | `node tests/web/lobby.js [scenario]` | host and join from the page and the game, invite links, failures in plain words | 4 min |
| web-netplay | `node tests/web/netplay.js [scenario]` | browser and native players through a relay, hidden and frozen tabs (`NETPLAY_SABOTAGE`), with WebTransport | 12 min |
| deploy | `tests/deploy/check-deploy.sh` | **`deploy.md` followed end to end** with the packaged site (below) | 1 to 3 min |
| deploy-apache | `tests/deploy/check-deploy.sh --server apache` | the same, behind an unprivileged Apache running the guide's Apache blocks (TLS, `/vnet` proxy, headers); **skipped, not passed, without Apache** | 1 min |

`scripts/test-all.sh --list` prints the steps. `WASM_DIR=DIR` runs the web tests on another build.

**The deployment test** packs the release, unpacks it as the guide says, serves it with a plain static server, runs a
relay with the guide's unit flags, edits `config.js` in the served copy with the guide's `sed` line, runs the guide's
`curl` checks, and drives the page in Chromium (under a non-loopback host name, so it acts as a public page): `?test=1`
does nothing, the demo downloads, one page hosts, another joins by the invite link, and a native client joins with
the guide's command line. The commands come from the guide itself (`tests/deploy/block.py` extracts the fenced blocks
after `<!-- check-deploy: NAME -->` markers), so a change to the guide that breaks it fails the test.

**The Apache variant** (`--server apache`, the `deploy-apache` step) needs `apache2` (`apt-get install apache2`) or `httpd`
and `openssl`; without Apache it prints `SKIPPED ...` and exits 77, which `test-all.sh` lists as SKIP. It starts Apache
as `nobody` in the foreground from a generated `httpd.conf` in Arch's layout, includes the guide's `apache-modules`,
`apache-site` and `apache-site-ssl` blocks (only ports, paths and the relay's port replaced) with a self-signed
certificate, and runs the same page checks through Apache's HTTPS and its `/vnet` proxy, plus header, redirect, listing
and UDP checks. `DEPLOY_MD=FILE` runs a broken copy of the guide for the failure proofs.

## Warnings

A clean build has none from this repository's code: native Makefile (with and without `WITH_VNET`), native CMake,
`scripts/build-wasm.sh`, and the MinGW-w64 builds (Makefile and CMake, with and without vnet; the Makefile's 32-bit
build and the addons too). Upstream's three `-Wunused-but-set-global` warnings for the cURL-only globals of
`cl_download.c` show in a full wasm build, and the addons compile with a few `-Wunused-but-set` of their own.
