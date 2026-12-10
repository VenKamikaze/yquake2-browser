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

## A private copy with your own registered files

For a copy of the page that only you and your household use. You own Quake II, its files sit on the same web server as
the page, and the web server only lets your local network read them. A link to the page then makes each visitor's browser
fetch the files itself, once; nothing else is needed on the page.

**The link.** Add one `data=` parameter per file to the page address. It can be repeated (at most 16). Each value is a
`.zip` (or `.pk3`) archive or a single file such as a `.pak`:

```
https://game.example.org/index.html?data=https://game.example.org/files/q2.zip
https://game.example.org/index.html?data=files/pak0.pak&data=files/pak1.pak
```

A relative value (`files/pak0.pak`) is read against the page's address. In a hand-written link, encode `?`, `&`, `#`
and `%` inside a value (`encodeURIComponent`); plain paths need nothing.

**Same site only.** The page refuses a value unless it is an `http` or `https` address on the very same origin as the page
(same scheme, host and port), says so in plain words, and fetches nothing. A link cannot make the page load files from
another site, and an address that redirects is not followed (not even to a place on the same site: give the final
address), so a redirect cannot lead the page elsewhere either. Cookies go only to this site. A link has no way to name
where a file goes; that is decided as for an upload (below).

**What happens to the files.** They are handled exactly as if the visitor had picked them in "Use your own Quake II
files": a zip is unpacked with the same size limits (a zip that claims to hold more than the page will unpack is refused),
a `.pak` is checked, and each file goes where an uploaded one would go. A zip with `baseq2/pak0.pak` and `ctf/pak0.pak`
in it keeps those places; a bare `pak0.pak` is recognised by what it holds (the base game's, or CTF's, and so on) and
a bare `pak1.pak` or `pak2.pak` goes to `baseq2`; a mod's `pak0.pak` never replaces the base game's. They are kept in the
visitor's browser (shown as "from a link to this site"), and the demo, if the site offers it, stays beside them. A mod's
`game.wasm` inside a zip still asks the visitor before it runs (`playing-online.md`, "Mods with their own program code").
As with an upload, these files are never sent to other players in an online game (`playing-online.md`, "Both players
need the same game"). The page shows what was added ("Added baseq2/pak0.pak, baseq2/pak1.pak from this site") and asks
nothing first: the link is on your own page and points at your own site.

**Fetched once.** The next visit asks the server only for the file's header (a `HEAD` request) and compares its size
(and `ETag` or `Last-Modified` where the server sends them) with what it installed from that address; if they match and
the files are still kept, nothing is downloaded. A changed file is fetched again. "Forget my game data" removes the
files and reloads the page without the `data=` parameters, so they do not come straight back.

**If it fails**, the page says why, in words (not found, refused by the web server, redirected, too big, not a zip or pak,
the network) and carries on with the demo or whatever data the browser already has. A visitor outside your network gets
the web server's 403 and the same message.

**Restricting the files to your network is the web server's job, not the page's.** Registered game data must never be
served publicly: id Software's licence does not allow it, and the page cannot enforce who may fetch a file. Put the
files in a folder of their own and let only your addresses read it. The page itself can stay public or not, as you
choose; a visitor from outside simply gets the 403.

Apache 2.4, in the site's virtual host (the files are in `files/` below the page's folder, say
`/var/www/quake2/files`; see `deploy.md`, "Apache"):

```apache
<Location "/files">
    # Only these networks (and this machine) may read the registered files. A <Location> is applied after the site's
    # <Directory>, so this replaces its "Require all granted" for this path.
    Require ip 192.168.0.0/16 10.0.0.0/8
    Require ip 127.0.0.1 ::1
</Location>

<Directory "/var/www/quake2/files">
    # No directory listing of the files (Options is not allowed in <Location>).
    Options -Indexes
</Directory>
```

Behind a reverse proxy the address Apache sees is the proxy's, so restrict at the proxy instead, or use
`RemoteIPHeader` with `RemoteIPInternalProxy`. Check from outside your network that `curl -I https://game.example.org/files/pak0.pak`
answers 403.

nginx, in the server block:

```nginx
location /files/ {
    allow 192.168.0.0/16;
    allow 10.0.0.0/8;
    allow 127.0.0.1;
    allow ::1;
    deny all;
    autoindex off;
}
```

Adjust the networks to yours. Do not put registered data in the folder of a page that other people use without this
restriction, and do not list it in `config.js` (`data.demo` is for id's demo only).

## Addon game modules

`ctf/game.wasm`, `xatrix/game.wasm` and `rogue/game.wasm` are code built from the addons' own sources
(`scripts/fetch-addons.sh`), not data; they ship in the release package. The page uses one only when the player's
own data for that game is there, so serving them hands out no id data.
