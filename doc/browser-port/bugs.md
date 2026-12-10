# Known problems, limits, and what has not been verified

Limits of the design, problems found and left, and things no test here could show. A fixed problem is not listed: its
fix is in `PLAN.md`'s implementation notes.

## Limits by design

- **Rooms:** 8 members (the relay's default, `-max-members`); co-op is 4 (the game's own limit). The host warns when
  `maxclients` exceeds what the room takes.
- **One room at a time** per client: a packet to another room (a ping, `rcon`) is refused with a message instead of tearing
  the connection down.
- **A game module is code that shares the engine's memory.** The import check and the consent dialog are hygiene and
  consent, not a sandbox (`code-facts.md`). Browsers compile at most 8 MB of WebAssembly synchronously on the page
  thread (measured in Chromium: 7.9 MB loads, 8.1 MB does not), so a mod's module is limited to 8 MB.
- **Emscripten never unloads a module:** starting the same game again keeps its globals; a game that does not initialise
  them itself would see the old values.
- **No `setjmp`/`longjmp` inside game modules.**
- **Keys and aliases a server bound earlier** and the player then uses count as the player's own commands, so they can
  start a mod's game (`remote` rule, `code-facts.md`). Only text that arrives from a server is marked.
- **`addip` filters cannot single out a room player:** a room address parses as 0.0.0.0 in the game's filter (comment in
  `g_svcmds.c`).
- **Room codes show only once the host's own player is in the game** (the page's and the menu's, by design: a joiner arriving
  while the host loads is queued by the server now, but the first players still find the host in its game).
- **The relay origin check is not authentication** (`deploy.md`): a client with no `Origin` header (a script, a native
  game) passes. The UDP port has no origin at all.
- **Retail xatrix and rogue paks** have no published SHA-256 here: they are recognised by MD5 and name, and their content
  markers (`xswamp.bsp`, `xintell.bsp`, `rmine1.bsp`, `rhangar1.bsp`) come from memory of the games' map lists, not from a
  file. A host's first download request for a retail pak0 stalls the game for about a second while it is hashed.
- **Retail `video/` files** stored by an upload use memory (the in-memory file system holds them).

## Seen and left alone

- WebGL warnings at renderer start ("texParameter: no texture bound to target") and per frame ("invalidateFramebuffer: invalid
  attachment"), and "GPU stall due to ReadPixels" in headless Chromium. Harmless.
- A full wasm build shows upstream's three `-Wunused-but-set-global` warnings for the cURL-only globals of `cl_download.c`;
  the addons compile with a few `-Wunused-but-set` of their own (upstream code).
- Joining takes up to about 3 s longer than needed when WebTransport is configured but blocked (the game waits for that
  try to time out before it uses the WebSocket).
- The timedemo runs at 45 to 50 frames a second in headless Chromium (software GL).
- A page that is hidden before its first frame (opened in a background tab) does not start the game until it is shown,
  unless a Host or Join request is pending (then hidden passes run for up to 30 s).

## Not verified

- **A real deployment:** a real domain and certificate, Caddy's and nginx's configurations, WebTransport with a certificate
  from a CA over a real network (the tests use the relay's development certificate on loopback), a reverse proxy's
  `X-Forwarded-For`, systemd, and a native player on another machine (`deploy.md`, "What was checked where").
- **Retail and addon data:** addon gameplay and maps (ctf, xatrix, rogue), the retail paks' hashes against real files, and
  the 3.20 point release as the real file (the tests build stand-ins of the same size).
- **Browsers other than Chromium** (Firefox, Safari: their WebAssembly compile limits, WebTransport support, storage
  rules), mobile browsers, screen readers on the dialogs, a really minimised window (Playwright keeps its pages visible; a
  tab hidden behind another was measured, a minimised window was not reachable under Xvfb).
- **Windows native on Windows:** the MinGW-w64 build is compiled and run under Wine here (`building.md`), never on
  Windows itself: real GPUs, sound, the launcher, the firewall and a Windows host on a real network are untested.
- **The `remote` rule** end to end (no server here sends a joiner `game`/`map`): the page's side is tested, the engine's
  flag by review.
- **A real third-party mod** built for this engine: none exists yet; the tests use the base game's code under other names.
- **The native menus and console** for rooms were checked by hand under Xvfb, not by a committed test (the page's are
  tested).
- **Rooms of more than 8** and long sessions beyond the tests' minutes.
