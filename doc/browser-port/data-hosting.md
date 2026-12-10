# Hosting the game data

The browser build does not contain the game. The page (`web/data.js`, `web/dataui.js`) gets the data from one of two
places, checks it, and keeps it in the visitor's browser: the demo your site serves, or files the player adds. This
page says what to put on the server and why that is all. The whole deployment is `deploy.md`.

## What a site may serve

Only **id Software's Quake II demo**, and only **unmodified, with its licence beside it**:

| File | Value |
|---|---|
| `q2-314-demo-x86.exe` | 39,015,499 bytes; MD5 `4d1cd4618e80a38db59304132ea0856c`; SHA-256 `7ace5a43983f10d6bdc9d9b6e17a1032ba6223118d389bd170df89b945a04a1e` (the values `web/config.js` declares and the page checks) |
| `license.txt` | the demo's licence text, taken from the same archive |

The archive is a self-extracting ZIP (277 entries): the page reads it as a ZIP in the browser
(`DecompressionStream('deflate-raw')`) and keeps `baseq2/pak0.pak` (MD5 `27d77240466ec4f3253256832b54db8a`, 48 MB,
with the maps `demo1` to `demo3` and the demo `q2demo1.dm2`), `baseq2/players/**` and `license.txt`. Serving the
archive itself keeps id's licence text with the data and needs no repackaging.

`scripts/fetch-demo-for-deploy.sh DIR` downloads it from `https://deponie.yamagi.org/quake2/idstuff/q2-314-demo-x86.exe`
(or `--demo-exe FILE` for a copy you have), checks size, MD5 and SHA-256, and puts the archive and `license.txt` into
`DIR`; a file that does not match is not put there. `scripts/package-release.sh --with-demo` does the same into the
package. **Read `license.txt` before you publish**: the demo's licence allows free electronic redistribution for
non-commercial use, with the licence attached; whether to serve it is your decision.

Never serve (and the repository never contains) anything else of id's: not the retail paks, not the 3.20 point release's
`pak1.pak`, `pak2.pak` and `ctf/pak0.pak`. The point release's licence forbids third-party redistribution; the page can
only show links to redistributors you trust (`point320` in `config.js`) and take the file the player downloaded and
drops on it, after checking the whole file (19,267,584 bytes, SHA-256
`f82197c8c8089202a4b3a85d8833b0c2e827a709d205c760369407c212488baa`) and taking out only those three paks. Remove
`point320` from your `config.js` to offer none.

## `config.js`

```js
window.Q2_CONFIG = {
  data: { demo: { url: 'q2-314-demo-x86.exe', size: 39015499, sha256: '7ace...', license: 'license.txt' } },
  point320: { size: 19267584, sha256: 'f821...', sources: [ { name: '...', url: 'https://...' } ] },
  relay: '',
  testMode: false
};
```

- `data.demo.url` is relative to the page (a full URL only if that server sends CORS headers; a public site should serve
  the file from its own origin). `size` and `sha256` are required: an entry without both is refused in words and the
  demo is not even downloaded. `license` names the licence file the page shows the player.
- Leave `demo` out for a site that only takes players' own files.
- `data.files` (a list of `{ url, path }`) is a development convenience: plain files, nothing checked or kept.

Changing `url`, `size` or `sha256` makes every returning visitor download the file again.

## Headers

- `.exe` as `application/octet-stream` (any server guesses it; this only stops `text/plain` guessing).
- No compression benefit (the archive is already deflated); the page counts the bytes it receives against the `size` in
  `config.js`, so its progress bar is right either way.
- Caching: the page asks `fetch` not to use the HTTP cache (`cache: 'no-store'`) and keeps its own copy in IndexedDB
  (database `yq2-data`), so a returning visitor makes no request for the file. Your server's headers matter only to other clients:
  `Cache-Control: public, max-age=86400` is fine. The page's own files are `no-cache` (`deploy.md`).
- CORS: not needed for a file on the page's own origin. For another origin the data server must send
  `Access-Control-Allow-Origin` with the page's origin (or `*`); a browser reports a blocked request like a network
  failure, and the page's message names both.

## What the page does with it

1. Downloads the archive with progress, checks size and SHA-256 (in JavaScript where `crypto.subtle` is missing, which
   it is on a plain `http://` page that is not localhost), refuses a mismatch before anything is kept.
2. Unpacks it with a size cap on every entry and keeps the three groups of files in IndexedDB; asks the browser to keep
   the data (`navigator.storage.persist()`) where that exists.
3. At the next visit the stored copy is hashed again (a damaged entry is dropped and downloaded again) and used.
4. Writes the files into the game's in-memory data directory (`/q2/<gamedir>/`) before the game starts. Saved games
   and the config live apart, in `~/.yq2` (IndexedDB), and are not touched by "Forget my game data".

## The player's own files

"Use your own Quake II files" (the data panel): a folder (a Quake II install or its `baseq2`), `.pak` / `.pkz` files, or a
`.zip`. Files are recognised by name and checksum against `web/gamedata.js` (demo, retail and 3.20 paks, their sizes
and hashes) and by content for the paks with no published hash (Reckoning, Ground Zero, retail pak0), and go to
the right game directory (`baseq2`, `ctf`, `xatrix`, `rogue`, or a mod's own folder). Also `players/`, `video/` and
`music/` (Ogg). Nothing is ever uploaded to a server. A bare `game.wasm` or a mod folder's `game.wasm` is a custom mod
(`playing-online.md`, "Mods with their own program code"): only after the consent dialog does it run.

**Hosts never send id's paks.** In a relay room (always, in a browser) a host refuses a file that comes from an id pak: one
whose SHA-256 or MD5 is in the engine's lists, or that has an id name in an id game directory; `video/` and `music/`;
program code. See `playing-online.md` ("Both players need the same game") and `code-facts.md`.

## Addon game modules

`ctf/game.wasm`, `xatrix/game.wasm` and `rogue/game.wasm` are code built from the addons' own sources
(`scripts/fetch-addons.sh`), not data; they ship in the release package. The page uses one only when the player's
own data for that game is there, so serving them hands out no id data.
