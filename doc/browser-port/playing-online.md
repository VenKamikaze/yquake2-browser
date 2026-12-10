# Playing online

How to host and join an online game of Yamagi Quake II in a browser and with
the native game, and what each failure message means. A page offers online
play only when its `web/config.js` names a relay (its `relay` entry); nothing
in a link can set or change the relay.

Running the relay and the site is `deploy.md`; the settings of a page are in `web/config.js`.

Adapted from doomlegacy-browser doco/browser/playing-online.md.

## Hosting

1. Open the page and wait for "Click to start". With a relay, the start
   screen has **Your name** (what the others see; this browser keeps it) and
   **Host an online game** with its choices:
   - **Game**: the game directories that have data (a `.pak` or `.pk3`) on
     this page: `baseq2`, a mod, and an addon (Capture the Flag, The
     Reckoning, Ground Zero) only when its data and its game module (the
     page's own `ctf/game.wasm`, `xatrix/game.wasm`, `rogue/game.wasm`) are
     both there;
   - **Mode**: deathmatch or co-op; Capture the Flag has one mode, Capture
     the Flag, which is multiplayer only (there is no co-op and no single
     player in it);
   - **Map**: the maps in that game's data, no others;
   - **Players**: at most 8 in deathmatch (the relay's room size), 4 in
     co-op (the game's own limit).
2. Press **Host** (Tab to it and Enter works too). The game starts and you
   play at once; others join while you play.
3. Once your own player is in the game, the **room panel** under the picture
   shows the **room code** (six letters and digits, such as `K7M2QX`), the
   **invite link** with **Copy invite link**, who is in the game ("Players:
   2 of 8: Max, Ned"), and the map and mode. The game prints the code on its
   console and shows it in the middle of the screen as well. Before that the
   line under the picture says the code shows once your game has loaded.
   (Players who join while your game is still loading no longer throw you
   out: the server now queues what it sends a loading player instead of
   dropping it, as stock Quake II did. The code still waits, so that the
   first players find you in the game.)
4. **Leave game** ends the game and brings back the start screen, where you
   can host or join another game without reloading. The others are told the
   host ended the game.

**Playing a mission pack alone.** When the page has the data and the module
of The Reckoning or Ground Zero, the start screen has a **Play** choice next
to the start button (Quake II, The Reckoning, Ground Zero). The game starts in
that game directory at its menu: New Game starts the mission pack. Capture
the Flag has no single-player game, so it is not in that choice: host it.

A link to host: `https://SITE/?host` (the start button then says "Click to
host a game"). A page never starts by itself: the browser lets a page play
sound only after a click. You may switch to another tab right after
clicking: the game still makes the room and gets you in.

While the game has the mouse, press **Esc** to use the page's buttons.

## Joining

- **From an invite link** (`https://SITE/?join=K7M2QX`): the start button
  says "Click to join room K7M2QX". Click it. A link with a wrong code
  starts nothing and says why.
- **From the start screen**: type the code into **Room code**, or paste the
  whole invite link there, and press Enter or **Join**. Upper or lower case
  does not matter. A code is six of the letters A to Z (no I or O) and the
  digits 2 to 9.
- **From the game's menu**: Esc, Multiplayer, **Join Network Server**: a
  "room code" field (in place of the server list, which a browser can never
  fill), type the code, Enter.
- **From the console** (the key under Esc): `connect K7M2QX` (or
  `connect room:K7M2QX`). `disconnect` leaves.
- **Hosting from the game's menu**: Multiplayer, **Start Network Server**:
  pick the map, the mode and the player limit as usual. The menu shows the
  room code once you are in the game (Esc, back to it); without a relay it
  says nobody else can join.

## With the native game

Native players use the same rooms through the relay's UDP address (ask
whoever runs the relay; here `relay.example.org:7777`):

```bash
quake2 +set net_relay_udp relay.example.org:7777 +set maxclients 8 +set deathmatch 1 +map q2dm1   # host: the room code is printed
q2ded  +set net_relay_udp relay.example.org:7777 +set maxclients 8 +set deathmatch 1 +map q2dm1   # a dedicated host
quake2 +set net_relay_udp relay.example.org:7777 +connect room:K7M2QX                              # join
```

A native game needs `room:` before the code; the browser takes the bare code
too. A dedicated server on a port other than 27910 is joined with
`connect room:CODE/10.0.0.1:PORT`.

## Both players need the same game

- **The same game data.** A host never sends id Software's own data to a
  player in a relay room, whether the host is a page or the native game.
  - *Paks.* A pak counts as id's when its MD5 or SHA-256 is in the engine's
    list of id paks (the MD5 sums of doc/020_installation.md, and the
    SHA-256 of the demo and the 3.20 paks; so renaming or moving one does
    not help), or when it has an id name in an id game directory
    (`baseq2/pak0` to `pak2`, `ctf/pak0`, `xatrix/pak0`, `rogue/pak0`).
    The host works this out the first time a relay player asks for a file
    from a pak, by reading the pak once (a retail pak0 takes a moment, and
    in a page the game stops for that moment, once per pak). A pak that
    cannot be read is treated as id's. Only paks of 1 MB or more are read
    for the MD5, and paks of the sizes of the known ones for the SHA-256.
  - *Video and music.* `video/` and `music/` files are never sent to relay
    players: the game does not need them to play.
  - *In a page,* loose files in `baseq2`, `ctf`, `xatrix` and `rogue` are
    the page's copy of id's data (the demo's `players/`, a retail install's
    files), and none is sent. The loose files of a mod you added (its own
    folder, such as a map in `mymod/maps/`) are sent, like a native host's.
  - *Program code and odd names.* `.wasm`, `.so`, `.dll` and `.dylib` files
    are never sent to relay players (below), nor is a name that ends in a
    dot, a space or a slash or has a `~` (a Windows host would read
    `game.dll.` as `game.dll`, and `GAME~1.WAS` as a short name).
  A joiner without the host's map, or without the data for the host's game
  (an addon such as The Reckoning), is told which and does not get in. A
  joiner who has the data needs no choice of its own: the host's server tells
  the joiner's game which game directory to use (Capture the Flag, The
  Reckoning or Ground Zero). Only the host runs the addon's game module.
  Everything else is sent as Quake II always did: a file from a third-party
  pak (a custom map or model in a community `.pak`) and, in a native
  game, loose files in the game directory. What a host shares this way is
  the host's own responsibility. Players on plain UDP (no relay, native
  only) get what they always got.
- **The same version.** A host of another protocol version refuses the
  joiner. Use the same release of the page and the native game.

## Game data from a link (private copies)

A page that a household hosts for itself can fetch the owner's registered game files from its own web server: the link
carries `?data=URL` (repeatable; a zip, a pk3 or a single file such as a pak, on the same site as the page, under a folder
that `config.js`'s `dataLinks` lists; off by default). The files
are installed like an upload, kept in the browser, and are never sent to other players in a room (the rules in "Both
players need the same game" apply to them as to any id pak). A mod's `game.wasm` in such a zip still asks before it
runs. The link syntax, the same-site rule and how to restrict the files to a local network are in `data-hosting.md`
("A private copy with your own registered files"). The link can be combined with `?join=CODE` and `?host`.

## Mods with their own program code

Some mods bring their own game code: in the browser, a `game.wasm` built for
it (an Emscripten side module, like the page's own `baseq2/game.wasm`). A
page can play such a mod alone or host it.

- **Adding one.** Open **Game data** and drop the mod's folder (or a `.zip`
  of it) with its paks and its `game.wasm`; the file must be
  `<mod folder>/game.wasm`. The page refuses, and says why:
  - a `game.wasm` for `baseq2`, `ctf`, `xatrix` or `rogue` (the page's own
    modules are never replaced), and a `game.wasm` without a folder (the
    page cannot tell which mod it belongs to: drop the mod's folder);
  - a folder name other than letters, digits and `_` (at most 32);
  - a file that is not a WebAssembly game module (no `GetGameAPI`, not a
    side module), one larger than 8 MB (the most a browser compiles at once
    in a page), one that needs a function the engine does not give game
    modules (the list is `scripts/game-abi.txt`), and one that asks the
    browser's loader to load other files with it (a game module must be one
    file: the loader would run those unchecked);
  - any other program file: `.so`, `.dll` and `.dylib` (desktop game code,
    which a browser cannot run) and other executables are never kept.
  The page keeps the file unchanged with its SHA-256. **Game data** lists
  each mod with its size and the start of its SHA-256, a **Remove** button,
  and, for one you allowed to run without asking, **Ask again**. **Forget my
  game data** removes the mods and every permission too.
- **The warning.** The mod's code does not run until you say so. Before it
  first runs (**Play**, **Host**, or `game`/`map` on the console) the page
  asks: the mod's code comes from the file named there, with its full
  SHA-256, not from this site; it runs inside this page and can do anything
  this page can, including reading your stored game data and talking to
  the network. **Cancel** (the default, and Escape) runs nothing. **Run this
  mod** runs it; with **Remember my choice for this exact file** the page
  does not ask again for that file. The permission belongs to the exact
  file: a changed `game.wasm` (another SHA-256) is asked about again. When
  you allowed it from the console, start the map again (`map demo1`). The
  engine itself refuses a mod's code whose SHA-256 you have not allowed,
  so nothing gets past the question. What you allow or take back in one tab
  of the page counts in its other tabs at once.
- **What the warning means.** A browser game module shares the engine's
  memory: it is not sandboxed from the page. Only run code from someone you
  trust, exactly as with a program you download.
- **Hosting.** **Host** offers the mod among the games, with its own maps
  and the base game's. The host's game runs the mod's code.
- **Joining.** A joiner does not need, download or run the mod's code: the
  host's game sets the joiner's game directory, and the joiner plays with
  its own data and the files the host may send (files from the mod's paks
  and its loose files). A host never sends program code (`.wasm`, `.so`,
  `.dll`, `.dylib` among a name's extensions, in any case and any folder)
  to a player in a relay room, and the game itself, in a page or native,
  refuses to download such a file from any server. A native server still
  offers its files to plain UDP players as before. A server can make a
  joiner's game run console commands (Quake II always could), including
  `game` and `map`: a game started that way runs only the site's own game
  code, never a mod's, even one you allowed, and the page says so instead
  of asking. (Keys or aliases a server set earlier, which you then use,
  count as your own commands.)

## What the messages mean

The page shows these under the picture and on the start screen, which comes
back after a failure; the game's own line is on its console.

| The page says | Why |
|---|---|
| This page cannot host or join an online game: it has no relay set up | `config.js` names no relay. Single player still works ("Click to start"). |
| That is not a room code | Not six letters and digits from the alphabet above, or not an invite link with `?join=CODE`. |
| There is no room with that code | The host has left, or the code is wrong. |
| The room is full | The relay's limit for a room (8 by default) is reached. |
| The game is full: the host allows no more players | The host's player limit (`maxclients`). The game asks once more 3 s later before it says so (a player who just left keeps a place for 2 s). |
| The relay is busy | The relay has too many rooms or players: try later. |
| The relay cannot be reached | Check your connection; the relay may be down. About 5 s. A host tries again by itself. |
| The connection to the relay was lost, so the game ended | The relay went away or ended the session. |
| The host ended the game | The host left (Leave game, quit, another game). |
| The host ended the game, or dropped you from it | The host's game ended you without saying why. |
| The host left, or can no longer be reached | The host's tab closed or its computer stopped answering: the line under the picture counts the seconds; the game ends after the timeout. |
| The host removed you from the game | You were kicked. |
| The host has a different version of the game | The protocol versions differ. |
| The host plays X, and this page has no game data for it | Add that game's data first. |
| The host is playing the map X, which this page's game data does not include | The map is in one of id's paks (never sent), or the host sends no maps. |
| The host's map X is another version of the one this page has | Both need the same map file. |
| The host refused you: ... | The host's game said no (its own reason, if it gave one). |
| The relay refused the game | The relay answered with an error of its own (another version of the relay, say). |
| This page was frozen | The browser or the computer stopped this page for a while; the host has probably dropped you. |
| You left the game | You pressed Leave game. |
