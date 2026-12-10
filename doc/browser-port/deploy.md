# Deploying the browser game and the relay

This guide puts the browser build of Yamagi Quake II on a web server and runs the vnet relay that online games go
through. Browser players then host and join games from the page, and native players join the same rooms over UDP.
It was followed end to end by `tests/deploy/check-deploy.sh` (what that does, and what it could not check, is at the
[end](#what-was-checked-where)). Commands are for a Linux server; nothing in the site itself depends on the web
server, the operating system or a directory name.

Placeholders used throughout (replace them with your own):

| Placeholder | Meaning |
|---|---|
| `game.example.org` | the public host name of the site (and, in the layout below, of the relay too) |
| `/var/www/quake2` | the directory the site is served from |
| `relay.example.org` | the relay's host name, only if the relay is on another machine than the web server |

No relay address, host name or domain is built into the game or the page: **the relay comes only from the deployed
`config.js`** (section 3). A site with no relay in `config.js` offers single player and nothing online.

## The layout

```
browser ──HTTPS (TCP 443)──▶ web server ──▶ /var/www/quake2   the page, the game, the demo data
        ──WSS   (TCP 443)──▶ web server ──▶ /vnet ──▶ relay 127.0.0.1:8080   (WebSocket)
        ──QUIC  (UDP 443)───────────────────────────▶ relay :443             (WebTransport, optional: see below)
native  ──UDP 7777──────────────────────────────────▶ relay :7777
```

The web server serves static files and forwards `/vnet` to the relay (it is the one that holds the TLS certificate:
a page served over HTTPS may only open `wss://` connections). Everything else the game needs happens in the
visitor's browser: the data is kept there, nothing is uploaded, no cookie is set.

### Ports to open

| Port | Protocol | For | Needed |
|---|---|---|---|
| 443 | TCP | the web server: the page, the data and the browsers' WebSocket (`/vnet`) | yes |
| 80 | TCP | the web server: the certificate's HTTP challenge and the redirect to HTTPS | if your CA needs it |
| 7777 | UDP | the relay: native players | only if native players are to join |
| 443 | UDP | the relay: WebTransport (HTTP/3) for browsers; **the web server must not use UDP 443 on that address** | no (see [WebTransport](#webtransport-optional)) |

Never open the relay's own HTTP (8080) or stats (8081) ports to the world: they stay on `127.0.0.1`.

## 1. Build the release

On your own computer (the output is WebAssembly and JavaScript, which runs the same everywhere). From a clone made
with `--recurse-submodules` (vnet is the submodule `ext/vnet`):

```bash
scripts/setup-emsdk.sh          # once: Emscripten 6.0.13, SDL 3 and CMake 3.31 into build-deps/ (EMSDK_DIR reuses an installed one)
scripts/build-wasm.sh           # the browser build into build-web/release/ (NO_ADDONS=1: baseq2 only, no git access to the addons)
```

`doc/browser-port/building.md` has the details, the other builds and the tests. Then pack the static site:

<!-- check-deploy: package -->
```bash
scripts/package-release.sh --with-demo
```

This writes `build/dist/yquake2-browser-VERSION.tar.gz` and its `.sha256` (the last line printed is the path).
`VERSION` is `git describe --tags --always`, with `-dirty` when the working tree differs from the commit; `--version
NAME` sets it. Options: `--out DIR`, `--build-dir DIR`, and `--demo-exe FILE` to use an already downloaded
`q2-314-demo-x86.exe` instead of downloading it. The package is reproducible: building the same tree twice gives the
same bytes (`SOURCE_DATE_EPOCH` is the commit's time unless you set it).

The tarball holds one directory with exactly what the site serves, and nothing else:

| File | About |
|---|---|
| `index.html`, `page.css` | the page |
| `page.js`, `lobby.js`, `data.js`, `dataui.js`, `gamedata.js`, `mods.js`, `ticker.js` | its scripts: start-up, host and join, game data, the mods dialog, the hidden-tab worker |
| `config.js` | the site's settings: the **template** with `relay: ''` and `testMode: false`; section 3 edits the deployed copy |
| `quake2.js`, `quake2.wasm` | the engine (about 1.5 MB, 0.5 MB gzipped) |
| `baseq2/game.wasm`, `ctf/`, `xatrix/`, `rogue/` `game.wasm` | the game modules (0.2 to 0.7 MB each; the addons are only in it when the build had them, and are used only for players who have that game's data) |
| `q2-314-demo-x86.exe`, `license.txt` | the id Software demo, **unmodified**, and its licence; only with `--with-demo` / `--demo-exe` |
| `LICENSE`, `LICENSE.vnet`, `MANIFEST.txt`, `SHA256SUMS` | the licence of this software (GPL-2.0-or-later), the licence of the vnet code in it (MIT), what the package is (version, source commit) and a checksum of every file |

**No game data is in the package except that demo archive.** The script packs only a fixed list of page files
from `web/` and refuses anything else there (a stray file, a directory, a symlink); it refuses a `config.js` that,
when it is run, names a relay or has `testMode` on (it is evaluated, not searched for text); it refuses a build that
differs from the page files; and it refuses a symlink, a file named `.pak`, `.pkz`, `.pk3`, `.wad` or `.bsp`, and
any file that begins like a pak (`PACK`), a zip (`PK`) or a Windows executable (`MZ`), under any name, except the
verified demo archive. Nothing in the files is a test hook that works on a public site (section 3).

## 2. Put the files on the server

```bash
scp build/dist/yquake2-browser-VERSION.tar.gz you@game.example.org:/tmp/       # then, on the server (this line is not run by the test):
```

<!-- check-deploy: unpack -->
```bash
sudo install -d /var/www/quake2
sudo tar -xzf /tmp/yquake2-browser-VERSION.tar.gz --strip-components=1 -C /var/www/quake2
cd /var/www/quake2 && sha256sum -c SHA256SUMS
```

`sha256sum -c` prints `OK` for every file. To update later, unpack the new version over the old one (or into a fresh
directory and switch a symlink): the files must change together, because `quake2.js` and `quake2.wasm` of
different builds do not start (the page says "The game could not start" and a reload fixes it once both are new).
Keep **your own `config.js`**: unpack to a scratch directory and copy over everything but that file, or re-apply
the edit of section 3 (the `sed` line is idempotent; `diff` the new template against yours in case a field was
added).

Nothing in the page needs to know its own URL path: it loads its files relatively, so any directory or sub-path
works (`https://game.example.org/games/quake2/`). The examples below serve it at the root.

### What the web server must do

- **Serve the files as they are**, from one directory, at the same relative paths. The page uses plain `fetch` for
  everything and sends no unusual request headers, so no CORS headers are needed for files on the same origin.
- **`Content-Type: application/wasm` for `.wasm`.** `quake2.wasm` is compiled while it downloads, which needs
  that type; with another one the browser falls back to a slower compile and logs "wasm streaming compile failed".
  JavaScript as `text/javascript`, CSS and HTML as usual, `.exe` as `application/octet-stream` (what any server
  guesses).
- **No special headers.** The build uses no threads: no `Cross-Origin-Opener-Policy`, no
  `Cross-Origin-Embedder-Policy`, no `SharedArrayBuffer`.
- **Caching: `Cache-Control: no-cache` on the page's files.** The page, its scripts, the engine and
  the game modules belong to one build and must never be mixed with an older copy; `no-cache` still lets the
  browser keep them and ask the server whether they changed (a `304` costs a few hundred bytes). The demo archive
  needs nothing: the page downloads it once, checks it and keeps its content in the browser's own storage
  (IndexedDB), without the HTTP cache (`cache: 'no-store'`), so a returning visitor makes no request for it at
  all. Optionally `Cache-Control: public, max-age=86400` on `q2-314-demo-x86.exe` for other clients.
- **Compression** (gzip, or brotli/zstd where the server has them) for `.js`, `.wasm`, `.html`, `.css`: it saves
  about two thirds of the engine's transfer. Do not bother with the demo archive, it is already deflated. The page
  reads the demo's size from `config.js`, so its progress bar is right with or without `Content-Encoding`.
- **HTTPS** for a public site (the relay's `wss://`, WebTransport, the storage API, and users' trust all need it). A
  plain `http://` site works for a LAN: [Without TLS](#without-tls).
- If you set a **Content-Security-Policy**: the page starts a worker from `ticker.js` and falls back to a `blob:`
  one when the policy forbids it (`worker-src 'self'` was tested, and the fallback when workers are refused);
  a full policy has not been tried, and WebAssembly needs `'wasm-unsafe-eval'` in `script-src`. Test yours.

### Any static server will do: a local trial

To see the page work before you set up a real server, with nothing but Python (this serves the plain files, on the
local machine only; `?test=1` works on it because it is a loopback address, as the test suite uses):

<!-- check-deploy: local-trial -->
```bash
cd /var/www/quake2 && python3 -m http.server 8000 --bind 127.0.0.1
```

Python's server sends `application/wasm` for `.wasm`, no compression and no cache headers: fine for a trial, not for
a site. `tests/deploy/check-deploy.sh` serves the package with exactly this.

### Caddy (TLS and certificates included)

`/etc/caddy/Caddyfile`; Caddy gets and renews the certificate by itself, serves `.wasm` as `application/wasm`,
and forwards `/vnet` (the relay's `README.md`, "TLS (`wss://`) in front of the relay", has this and the nginx
version). The first block turns **HTTP/3 off**: Caddy 2.6 and later serve HTTP/3 on UDP 443 by default, which is the
port the relay's WebTransport needs on the same address (a relay started with `-wt :443` then fails with "address
already in use", and the unit's `Restart=on-failure` loops). Leave that block out if the relay has no `-wt` or its
own address (see [WebTransport](#webtransport-optional)); browsers lose nothing by the page coming over HTTP/2:

<!-- check-deploy: caddyfile -->
```
{
    servers {
        protocols h1 h2
    }
}

game.example.org {
    root * /var/www/quake2
    encode zstd gzip
    header Cache-Control "no-cache"
    reverse_proxy /vnet 127.0.0.1:8080
    file_server
}
```

### nginx

With a certificate from your CA (the `ssl_certificate` lines), the same things:

<!-- check-deploy: nginx-site -->
```nginx
server {
    listen 80;
    server_name game.example.org;
    return 301 https://$host$request_uri;
}

server {
    listen 443 ssl;
    server_name game.example.org;
    ssl_certificate     /etc/ssl/game.example.org/fullchain.pem;
    ssl_certificate_key /etc/ssl/game.example.org/privkey.pem;
    root /var/www/quake2;

    gzip on;
    gzip_types text/javascript application/javascript text/css application/wasm;
    add_header Cache-Control "no-cache" always;
    location = /q2-314-demo-x86.exe { add_header Cache-Control "public, max-age=86400" always; }

    location /vnet {
        proxy_pass http://127.0.0.1:8080;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header X-Forwarded-For $remote_addr;   # set, not appended: nothing the client sent gets through
        proxy_read_timeout 1h;
    }
}
```

Do not add `listen 443 quic` (HTTP/3) to this server if the relay serves WebTransport on the same address: both want
UDP 443. nginx's `mime.types` has `application/wasm wasm;` from version 1.19; if yours has not, add that line. Any other
server (a CDN, an object store with a CDN in front) does the same job; the relay is the only part that needs a proxy.
Apache has its own section next.

### Apache (Arch Linux)

The same things with Apache 2.4.58 or later (the WebSocket proxying needs 2.4.47, `DeflateAlterETag` 2.4.58), written for
Arch Linux: the `apache` package (`sudo pacman -S apache`), its configuration in `/etc/httpd/conf/`, the service
`httpd`, and Let's Encrypt's `certbot` for the certificate. On Debian and Ubuntu the package is `apache2`, the
configuration is in `/etc/apache2/` (a site file in `sites-available/`, enabled with `a2ensite`), the service is `apache2`,
and the modules below are switched on with `a2enmod mime filter deflate headers rewrite proxy proxy_http ssl socache_shmcb`
instead of the `LoadModule` lines (that is also where the test runs: see the end). There, `a2enmod ssl` already
gives you `Listen 443` (`ports.conf`) and the TLS session cache (`ssl.conf`): leave `Listen 443` and `SSLSessionCache` out
of the HTTPS block below, or Apache will not start (`/run/httpd` does not exist there either).

**1. Modules.** In `/etc/httpd/conf/httpd.conf` make sure these are loaded (uncomment the lines; some are already,
and `mod_authz_core` and `mod_dir` are in Arch's default file). `mod_proxy_wstunnel` is not needed: `upgrade=websocket` on
`ProxyPass` does its job.

<!-- check-deploy: apache-modules -->
```apache
LoadModule mime_module modules/mod_mime.so
LoadModule filter_module modules/mod_filter.so
LoadModule deflate_module modules/mod_deflate.so
LoadModule headers_module modules/mod_headers.so
LoadModule rewrite_module modules/mod_rewrite.so
LoadModule proxy_module modules/mod_proxy.so
LoadModule proxy_http_module modules/mod_proxy_http.so
LoadModule ssl_module modules/mod_ssl.so
LoadModule socache_shmcb_module modules/mod_socache_shmcb.so
```

Then add `Include conf/extra/quake2.conf` and `Include conf/extra/quake2-ssl.conf` at the end of `httpd.conf`. There
are two files because the certificate has to be fetched while Apache already answers on port 80, and the HTTPS virtual host
cannot start before the certificate exists. Give the site's directory (section 2) to the user Apache runs as, or at
least make it readable (`http` on Arch, `www-data` on Debian; the default modes of the unpack step are enough).

**2. The port-80 virtual host**, `/etc/httpd/conf/extra/quake2.conf`: the redirect to HTTPS, except for the CA's
challenge files (if you have a `:80` virtual host already, put the three rewrite lines in it; the `<Directory>` below stays
as it is):

<!-- check-deploy: apache-site -->
```apache
<VirtualHost *:80>
    ServerName game.example.org
    DocumentRoot "/var/www/quake2"
    # Everything to HTTPS, except Let's Encrypt's challenge files. (The host name is written out:
    # a request's own Host header must not decide where the redirect goes.)
    RewriteEngine on
    RewriteCond %{REQUEST_URI} !^/\.well-known/acme-challenge/
    RewriteRule ^ https://game.example.org%{REQUEST_URI} [R=301,L]
</VirtualHost>

# The site's directory, for every virtual host: Arch's default file denies everything outside /srv/http, and a
# <Directory> inside a virtual host applies to that host only, so without this the challenge files of step 3
# (and of every renewal) get 403 on port 80.
<Directory "/var/www/quake2">
    Require all granted
    Options -Indexes
</Directory>
```

Start Apache with that file alone: `sudo apachectl configtest && sudo systemctl enable --now httpd` (do not include
`quake2-ssl.conf` yet).

**3. The certificate.** For a host that the internet can reach on TCP 80, certbot's webroot method gets a Let's Encrypt
certificate through the running Apache (`sudo pacman -S certbot`; with TCP 80 closed use certbot's DNS challenge):

```bash
sudo certbot certonly --webroot -w /var/www/quake2 -d game.example.org      # not run by the test
sudo systemctl enable --now certbot-renew.timer      # the timer Arch's certbot package ships; `systemctl list-timers` shows it
printf '#!/bin/sh\nsystemctl reload httpd\n' | sudo tee /etc/letsencrypt/renewal-hooks/deploy/httpd.sh && sudo chmod +x /etc/letsencrypt/renewal-hooks/deploy/httpd.sh
```

(`certbot --apache`, with the `certbot-apache` package, also works and writes its own HTTPS virtual host; then take
the `<Directory>`, header and proxy lines of the next block into that one instead of including the file. The webroot
method keeps the configuration exactly as shown here.) With the certificate in place, the relay's WebTransport can use the
same files; see [WebTransport](#webtransport-optional).

**4. The HTTPS virtual host**, `/etc/httpd/conf/extra/quake2-ssl.conf`, then `sudo apachectl configtest && sudo systemctl reload httpd`:

<!-- check-deploy: apache-site-ssl -->
```apache
Listen 443
# TLS session resumption, as Arch's conf/extra/httpd-ssl.conf sets it (leave it out if you include that file, and then
# also leave out "Listen 443")
SSLSessionCache "shmcb:/run/httpd/ssl_scache(512000)"

<VirtualHost *:443>
    ServerName game.example.org
    DocumentRoot "/var/www/quake2"
    SSLEngine on
    SSLCertificateFile    /etc/letsencrypt/live/game.example.org/fullchain.pem
    SSLCertificateKeyFile /etc/letsencrypt/live/game.example.org/privkey.pem

    # Keep the ETag of a compressed answer as it is, so that a browser revalidating a file gets "304 Not Modified"
    # instead of the whole file again (Apache 2.4.58 or later; allowed here, not in <Directory>).
    DeflateAlterETag NoChange

    <Directory "/var/www/quake2">
        Require all granted
        # No directory listings (a broader <Directory> of yours may turn them on).
        Options -Indexes
        AddType application/wasm .wasm
        AddType text/javascript .js
        AddType application/octet-stream .exe
        AddOutputFilterByType DEFLATE text/html text/css text/javascript application/javascript application/wasm
        # Revalidate on every load: the page, its scripts, the engine and the game modules are one build
        # (unchanged files come back as 304). No Cross-Origin-Opener/Embedder-Policy: the build needs none.
        Header set Cache-Control "no-cache"
        <Files "q2-314-demo-x86.exe">
            Header set Cache-Control "public, max-age=86400"
        </Files>
    </Directory>

    # The relay's WebSocket endpoint. mod_proxy adds the client's address to X-Forwarded-For after whatever the
    # client sent, and the relay (-trust-forwarded-for) reads the last entry, the one Apache wrote.
    ProxyRequests off
    ProxyPass        /vnet http://127.0.0.1:8080/vnet upgrade=websocket
    ProxyPassReverse /vnet http://127.0.0.1:8080/vnet
</VirtualHost>
```

Notes:

- Every file but the demo archive is `no-cache`, the `.wasm` included: a long `max-age` on `quake2.wasm` lets a browser keep
  an old engine next to a new `quake2.js` after an update, and the page then says "The game could not start".
  (The `AddType` lines state the three types that matter instead of trusting the distribution's `mime.types`; the
  demo archive is not compressed, it is deflated already.)
- `curl --http1.1` in [Check it](#6-check-it) matters when your Apache also speaks HTTP/2 (`Protocols h2 http/1.1`):
  a WebSocket upgrade is an HTTP/1.1 request, which browsers send for it.
- **UDP 443 and WebTransport.** Apache 2.4 has no HTTP/3 and no QUIC module, and `mod_http2` is TCP only, so Apache
  binds TCP 443 and nothing on UDP: the relay's `-wt :443` does not clash with it, unlike Caddy and nginx with
  HTTP/3 (the test checks that no Apache process holds a UDP socket). Do not put an HTTP/3-capable proxy or CDN agent
  on the same address.
- No `timeout=` is needed on `ProxyPass`: the relay pings every 5 seconds, so an idle connection stays open (one was
  still open after 80 s under Apache's default 60 s `Timeout`, as measured by a reviewer).
- The proxy lines are the only part the relay needs; for a relay on another machine put them in a virtual host of
  that machine's name (`relay.example.org`) and set `relay: 'wss://relay.example.org/vnet'` in `config.js`.

## 3. `config.js`: the relay, the demo, test mode

`config.js` is the one file you edit, **in the deployed directory**, never in `build-web/release` (every build
overwrites that one) and never in `web/config.js` (the template, which ships with `relay: ''`). Its header comment
explains every field. To turn online play on, give it the relay's WebSocket URL:

<!-- check-deploy: config -->
```bash
sudo sed -i "s#^\( *\)relay: '',#\1relay: 'wss://game.example.org/vnet',#" /var/www/quake2/config.js
grep -n "relay:\|testMode:" /var/www/quake2/config.js
```

- `relay`: `wss://HOST/vnet` for a relay behind TLS (the game then also tries WebTransport at `https://HOST/vnet` and
  uses the WebSocket when that fails), or `ws://HOST:PORT/vnet` on a plain-HTTP LAN. Lower-case scheme, at most 255
  characters. Empty: no online play, the page offers none, and the game says so. When `relay` is set, **nothing in the page
  address can change it** (`relay=` parameters are ignored, even with `?test=1`), and the game's relay settings
  are read-only: a link cannot send your visitors through someone else's relay. The relay's host does not need to
  be the page's: `relay: 'wss://relay.example.org/vnet'` for a relay on another machine.
- `testMode` **must stay `false`**. With `true`, a link with `?test=1` turns on the page's test hooks on any
  host, among them `args=`, which hands the visitor's game any command line. With `false`, `?test=1` acts only on
  a page served from the machine itself (`localhost`, `127.x.x.x`, `::1`); on your site it does nothing, and the
  console says "?test=1 is ignored" once. Check it ([Check it](#6-check-it)).
- `data.demo`: the demo archive; `url` is relative to the page. The file and licence it names must be in the
  directory (`--with-demo` put them there); remove `demo` for a site that only accepts the players' own files
  (the page then offers the upload only). `point320` lists where players may fetch the 3.20 point release
  themselves; see [Game data](#7-game-data) before you touch it.

## 4. The relay

The relay is one static Go binary with no run-time dependencies, built from `ext/vnet/relay` (its `README.md`
lists every flag and limit; `ext/vnet/doco/relay-protocol.md` has the wire format). It makes no outbound
connections and needs no files. Build it (Go 1.24 or later) on your computer, for the server's architecture, or on
the server:

<!-- check-deploy: relay-build -->
```bash
scripts/build-relay.sh --out build/relay/vnet-relay
GOOS=linux GOARCH=amd64 CGO_ENABLED=0 go build -C ext/vnet/relay -trimpath -o "$PWD/build/relay/vnet-relay-linux-amd64" ./cmd/vnet-relay   # for another machine
```

Install it and give it its own user (these two commands change the system and are **not run by the test**):

```bash
sudo install -m 755 build/relay/vnet-relay /usr/local/bin/vnet-relay
sudo useradd --system --no-create-home --shell /usr/sbin/nologin vnet-relay
```

Then check that it runs (it prints one `LISTEN ...` line with the ports it bound; Ctrl+C stops it; the test runs this
line, from the build directory, for three seconds):

<!-- check-deploy: relay-trial -->
```bash
vnet-relay -udp 127.0.0.1:0 -http 127.0.0.1:0
```

### The service

`/etc/systemd/system/vnet-relay.service`:

<!-- check-deploy: relay-unit -->
```ini
[Unit]
Description=vnet relay (Quake II network games)
After=network-online.target
Wants=network-online.target

[Service]
User=vnet-relay
ExecStart=/usr/local/bin/vnet-relay \
    -udp :7777 \
    -http 127.0.0.1:8080 -trust-forwarded-for \
    -origins game.example.org \
    -stats 127.0.0.1:8081 \
    -v
Restart=on-failure
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=yes
LockPersonality=yes
SystemCallFilter=@system-service

# Port 443 for -wt needs, in addition (see WebTransport below):
#   CapabilityBoundingSet=CAP_NET_BIND_SERVICE    (replacing the empty line above)
#   AmbientCapabilities=CAP_NET_BIND_SERVICE

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now vnet-relay      # not run by the test
```

The relay needs no capability, no files and no devices (it only reads its certificate files for `-wt`, and logs to
standard output, which systemd takes), so the unit gives it nothing: no capabilities, a read-only file system,
only IPv4 and IPv6 sockets and the ordinary system calls. The test cannot run systemd (see the end): it checks that
the unit has these lines and runs the relay with the unit's flags by hand. If the relay does not start under the
unit, `journalctl -u vnet-relay` says why; remove the `System*`/`Restrict*` lines one at a time to find which one
your system objects to (an old systemd may not know a name, and ignores it with a warning).

What the flags do:

- `-udp :7777`: native players (UDP). Leave it out (`-udp ''`) to run a browsers-only relay.
- `-http 127.0.0.1:8080`: the WebSocket endpoint `/vnet` (and `/healthz`), on the loopback address: only the web
  server reaches it. `-trust-forwarded-for` makes the relay count players by the address the proxy saw (the proxy
  must set `X-Forwarded-For` itself, as the configurations above do; on a relay that is reachable directly, leave this
  flag out or anyone can claim any address).
- `-stats 127.0.0.1:8081`: `/stats` counters as JSON, private, off by default.
- `-origins game.example.org`: see below.
- Room size is `-max-members` (default 8; the page offers at most 8 players in deathmatch and 4 in co-op). The per-address and rate limits
  of the defaults fit Quake II (600 packets and 600 kB per second per player, a room of 8); `README.md` of the relay
  lists them if you expect many players behind one address.

### Making the relay usable only from your own site

`-origins HOST[,HOST...]` lists the page hosts allowed to open a connection. The relay compares each WebSocket
(and WebTransport) request's `Origin` header with the list, **exactly, as `host` or `host:port`, ignoring case and the
scheme**, and answers anything else with `403 Forbidden`. A site on a non-standard port needs the port
(`-origins game.example.org:8443`); several sites are a comma-separated list **without spaces** (the relay splits on commas and does not trim, so a space becomes part of the host). The default, `*`, allows every page.

What that does and does not give you, because the relay's own documentation is honest about it too:

- It stops **other websites' pages** from using your relay: a visitor's browser sets `Origin` and cannot be told to
  lie about it by a page. That is what "usable only from the user's own domain" means here.
- It is **not authentication**. A request with no `Origin` header (a script, `curl`, a native client) is let through;
  anyone who knows the address can still talk to the relay from outside a browser. So do not advertise it, keep
  rooms' codes private, and rely on the relay's limits (per-address caps, rate limits, `-max-rooms`) to bound what
  a stranger can do. The relay forwards datagrams only between members of the same room and holds no secrets.
- **The UDP port has no origin at all.** If only browsers should use the relay, do not open UDP 7777 (or give
  `-udp ''`); if native players are to join, open it, perhaps only to their addresses in the firewall. The UDP path is
  not encrypted.
- The relay's host name is part of your page (`config.js`), so anyone who opens the page sees it. "Unadvertised"
  means not published, not secret.

### WebTransport (optional)

Browsers use WebTransport (HTTP/3 datagrams over QUIC) when the relay offers it, and fall back to the WebSocket
otherwise; the game works with either (one lost packet does not hold up the ones behind it with WebTransport, so it
is better on a lossy link). It needs a real TLS certificate for the relay's host name that the relay itself reads, and UDP
443 (or another port) reachable. Start without it, add it when the rest works.

**UDP 443 has one owner per address.** The game takes the WebTransport address from the `wss://` URL in `config.js`
(same host, same port number, see below), and the page's host name usually has the web server on it, which today
serves HTTP/3 on UDP 443 too. Choose one of these, or the relay will not start ("address already in use") and the unit
restarts it forever:

1. **The web server does not do HTTP/3 on that address.** Caddy: the global `servers { protocols h1 h2 }` block of the
   Caddyfile above. nginx: no `listen 443 quic` (the guide's server block has none). Then the relay takes UDP 443.
2. **The relay has its own address.** Give the machine a second IP, or run the relay on another machine, bind
   `-wt` to that address (`-wt 203.0.113.7:443`), publish a second host name for it (`relay.example.org`) and put
   `relay: 'wss://relay.example.org/vnet'` in `config.js`; the web server (or a second one) must then serve `/vnet` for
   that host name too, so the page's WebSocket works. The web server may keep HTTP/3 for the page.
3. **Another port.** `-wt :4433` is taken from the port in the `wss://` URL, so this needs the WebSocket on that port
   number as well: only for a relay with its own host name (option 2), not for a shared one.

- Give the relay `-wt :443 -wt-cert /etc/vnet-relay/certs/fullchain.pem -wt-key /etc/vnet-relay/certs/privkey.pem`.
  The game takes the WebTransport address from the `wss://` URL in `config.js`: the same host, port and path with
  `https://` (`wss://game.example.org/vnet` gives `https://game.example.org/vnet`, UDP 443), so the relay's `-wt` port is
  the number in that URL. Binding a port below 1024 needs, in the unit, `AmbientCapabilities=CAP_NET_BIND_SERVICE` and
  `CapabilityBoundingSet=CAP_NET_BIND_SERVICE` instead of the empty `CapabilityBoundingSet=`; with a port of 1024 or more
  leave the unit as it is. The relay re-reads the certificate files when they change
  (checked at most once a minute), so a renewal needs no restart. It does not do ACME itself.
- The relay runs as its own user and cannot read your CA client's private directory: give it a copy that a renewal
  hook refreshes (for certbot, a script in `/etc/letsencrypt/renewal-hooks/deploy/` that `install`s `fullchain.pem`
  and `privkey.pem` into `/etc/vnet-relay/certs`, owned by group `vnet-relay`, key mode 640). With Caddy the
  certificates are in Caddy's data directory and Caddy has no hook: a systemd timer, or a `.path` unit watching the
  certificate file, must run the same copy after a renewal (about every 60 days), or the relay's copy expires and
  WebTransport stops working (the WebSocket does not use it; the relay logs the failure). Not tried here. The same name as the page's keeps one
  certificate for both.
- QUIC wants bigger UDP buffers: `sysctl -w net.core.rmem_max=7500000 net.core.wmem_max=7500000` (in a file
  `/etc/sysctl.d/90-vnet-relay.conf`). It works without, with less headroom.
- `-dev-cert` is for local trials only (a self-signed certificate, valid 13 days, new at every start) and is what
  the test suites use. Never use it for players.
- Corporate networks and some mobile carriers block outgoing UDP 443; those visitors fall back to the WebSocket
  by themselves (after up to about 3 s while they join).

Not tried here: WebTransport with a real certificate and a real domain (section [What was checked where](#what-was-checked-where)).

### Without TLS

A plain `http://` site on a LAN works: serve the files over HTTP, set `relay: 'ws://game.example.org/vnet'` (or
`ws://HOST:8080/vnet` straight to the relay, with `-http :8080` and `-origins HOST:PORT` of the page), and
leave out WebTransport (a browser allows it only on secure pages). A page served over `https://` cannot open
`ws://`, and the reverse is fine. The data is still kept by the page (a plain page has no `navigator.storage`, so the
browser may drop it under storage pressure and the page downloads it again).

## 5. Native players

Native players (the game built from this repository; the stock Yamagi release has no relay support) join a room by
its code through the relay's UDP port. They build the Makefile version, which includes vnet:

```bash
git clone --recurse-submodules <this repository> && cd yquake2-browser
scripts/setup.sh                 # packages: compiler, SDL, OpenGL, OpenAL, cURL (apt or pacman)
scripts/build-native.sh          # release/quake2, release/q2ded, release/baseq2/game.so
scripts/fetch-test-data.sh       # the demo, as testdata/ (or point -datadir at a Quake II install)
```

The first line joins a room, the second hosts one (the test runs only the first):

<!-- check-deploy: desktop-join -->
```bash
release/quake2 -datadir testdata +set net_relay_udp game.example.org:7777 +connect room:CODE                # join a room
release/quake2 -datadir testdata +set net_relay_udp game.example.org:7777 +set maxclients 8 +set deathmatch 1 +map demo1   # host: the room code is printed
```

`net_relay_udp` is `HOST:PORT` (not a URL), saved in `config.cfg` once set. `connect room:CODE` joins (a native game
needs `room:` before the code; browsers take the bare code). A dedicated server is `release/q2ded` with the same
`+set` arguments. Players need the same game data (the demo can only play demo maps), and **the same build**: the
protocol version is fixed (34), so a client of another commit is not refused by version, but a page and a native game
only play each other reliably when built from one source commit (game code, network messages and data checks
can differ). After you redeploy, tell native players which commit the site runs (`MANIFEST.txt` in the site
directory says it).

`doc/browser-port/playing-online.md` explains hosting, joining, what the messages mean and what a host may send.

## 6. Check it

`tests/deploy/check-deploy.sh` does all of this on one machine. By hand, from any computer, the checks below
(expected answers under each command):

<!-- check-deploy: curl-checks -->
```bash
curl -sI -H 'Accept-Encoding: gzip' https://game.example.org/quake2.wasm | grep -iE '^HTTP|^cache-control|^content-type'
#   HTTP/... 200
#   content-type: application/wasm
#   cache-control: no-cache            (whatever your server sends for "revalidate", not a long max-age)

curl -s https://game.example.org/config.js | grep -E '^ *(testMode|relay):'
#   relay: 'wss://game.example.org/vnet',
#   testMode: false,

curl -s https://game.example.org/MANIFEST.txt | head -3
#   Yamagi Quake II, browser port: static site, version ...

curl -si --http1.1 -N --max-time 3 https://game.example.org/vnet \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Origin: https://game.example.org' | head -1
#   HTTP/1.1 101 Switching Protocols

curl -si --http1.1 -N --max-time 3 https://game.example.org/vnet \
    -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
    -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' -H 'Origin: https://elsewhere.example.net' | head -1
#   HTTP/1.1 403 Forbidden         (a page of another site cannot use the relay)
```

(`101` missing: `502`/`503` mean the relay is not running or not on the port the proxy names, `400` that the proxy does
not pass the upgrade, `200`/`404` that there is no `/vnet` route; `403` for your own origin means `-origins` does not
list it exactly as the browser writes it, port included.) On the server: `curl -s 127.0.0.1:8080/healthz` prints
`ok` and `curl -s 127.0.0.1:8081/stats` the counters; from another machine neither port may answer.

**Test mode is off** (check it before you play): open `https://game.example.org/?test=1&args=%2Bmap%20demo1`. The page must
look exactly as without `?test=1`, and the browser console (F12) says once "?test=1 is ignored". (With `testMode: true` that
parameter would start the game on demo1: never leave that on a public site.)

Then play, as your visitors do:

1. **Host.** Open the page, type a name and press **Host an online game**. The game starts and the room panel under the
   picture shows the six-character room code, the invite link and "Players: 1 of 4" (4 is the start screen's default choice; a host can pick up to 8 in deathmatch).
2. **Join.** Open the invite link on another machine (or a private window), type a name and click join: the game
   starts in the running game and both panels say "Players: 2 of 4".
3. **A native player** joins with the code (section 5): the panels say "Players: 3 of 4".
4. **The transport.** In each browser's console (F12) the game prints "Room made: connected to the relay by relay-wt." for the host
   (WebTransport) or `relay-ws` (the WebSocket, which works as well), and "Room CODE: connected to the relay by
   relay-ws." for a joiner; a native game says `relay-udp`.

## 7. Game data

The page needs the id data to play. The deployed site offers two things, and nothing else (the decisions are in
`doc/browser-port/PLAN.md`, D14 and the user decisions); `doc/browser-port/data-hosting.md` has the details:

- **The demo, by default.** `--with-demo` (or `scripts/fetch-demo-for-deploy.sh DIR`, which the packaging calls)
  puts `q2-314-demo-x86.exe` and `license.txt` in the site directory. The download is from
  `https://deponie.yamagi.org/quake2/idstuff/q2-314-demo-x86.exe` and is checked (39,015,499 bytes, MD5
  `4d1cd4618e80a38db59304132ea0856c`, SHA-256 as in `config.js`); a copy that does not match is not put in. It
  is served **unmodified, with its licence beside it**, which is what id's demo licence allows
  (free electronic redistribution, non-commercial, with the licence attached). Read `license.txt` before you publish;
  whether to serve it is your decision.
- **The player's own files.** "Use your own Quake II files" takes a registered install (a folder, `.pak` files or a
  `.zip`), checked against known checksums and kept in the visitor's browser only. Retail data is **never** served
  from your site, and never sent to other players by the game (hosts refuse id's own paks to relay players).
- **Not offered:** the 3.20 point release (`pak1`, `pak2`, Capture the Flag data). Its licence forbids third-party
  redistribution, so your server must not host it. `config.js`'s `point320` only lists the redistributors where a
  player can get it for themselves; remove it to offer none.

Addon game modules (`ctf`, `xatrix`, `rogue` `game.wasm`) are code, not data: they ship in the package. A page
uses one only when the player's own data for that game is there. Mods with their own code are uploaded by players
(with a consent dialog), never hosted.

## Updating

- **The site:** build, package, unpack over the old files (section 2), keep `config.js`. Browsers get the new build on
  their next page load; a page that is already open runs the old one until it is reloaded. If the protocol version
  changed (`doc/browser-port/code-facts.md`), an old tab joining a new host is refused with "a different version";
  reloading fixes it. Tell native players the new commit.
- **The relay:** rebuild, `sudo install` it, `sudo systemctl restart vnet-relay`. A restart ends every room in
  progress: players see "the connection to the relay was lost".

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| the page says "Click to start" but offers no Host or Join | `relay` in the deployed `config.js` is empty |
| "The game could not start", a `LinkError`, or a blank page after a redeploy | `quake2.js` and `quake2.wasm` of different builds (a cached old one, or a copy in progress): check `Cache-Control`, reload |
| "wasm streaming compile failed" in the console | `.wasm` is not served as `application/wasm` (the game still starts, slower) |
| "The game data could not be downloaded: ... answered 404" | `q2-314-demo-x86.exe` or `license.txt` is not in the site directory (`--with-demo`), or `data.demo.url` is wrong |
| the data's SHA-256 or size differs | the file is not the declared one (a repacked or cut archive): serve the unmodified file |
| "The relay cannot be reached" | the relay is not running, the proxy has no `/vnet` route, or `-origins` does not list the page's host (run the `curl` checks) |
| browsers always say `relay-ws`, never `relay-wt` | WebTransport is not set up (no `-wt`, UDP 443 closed, or the certificate unreadable: see the relay's log); harmless |
| joining takes about 3 s longer than it should | the game tries WebTransport first and waits for that to time out; harmless |
| "There is no room with that code" | wrong code, or the host left, or the relay restarted since |
| `?test=1` does nothing on your site | as designed: `testMode` is `false` |
| `rate_limited` or `*_drops` grow in `/stats` | a stalled player resending, or limits too low for your room size: see the relay's `README.md` |

`playing-online.md` lists every message the page shows.

## What was checked where

`tests/deploy/check-deploy.sh` follows this guide in the development container (Linux, x86_64, no Caddy or nginx
installed, no systemd), taking the blocks marked `check-deploy` as written (the placeholders and the
ports replaced):

- `scripts/package-release.sh --with-demo` (with the demo archive from `testdata/`), checks the package (files, no
  game data, the checksums, `sha256sum -c`, reproducibility), unpacks it as the guide does and verifies it;
- serves the unpacked directory with `python3 -m http.server`, no test server and no `testdata/` mount, and
  runs the `config.js` edit on the deployed copy;
- builds the relay with the guide's line (into its scratch directory), runs the guide's trial line for three seconds,
  checks that the unit has its hardening lines, runs the relay with the unit's flags (`-origins` the page's host and
  port, the web server's address in `-trust-forwarded-for` mode), runs the `curl` checks against the relay's WebSocket
  (`101` for the page's origin, `403` for another);
- opens the page in Chromium under a host name that is not loopback (mapped to 127.0.0.1 with Chromium's
  `--host-resolver-rules`), checks that `?test=1` does nothing and that no test hook exists, loads the demo data
  through the page's own download, hosts a game from one page, joins it from a second page with the invite link, checks
  the room panel on both and that both players are in the game, and joins it from a native client with the guide's
  `release/quake2` command line when the native client and `xvfb-run` are available.

`tests/deploy/check-deploy.sh --server apache` (the `deploy-apache` step of `scripts/test-all.sh`; it is skipped, not
passed, where no Apache is installed) runs the [Apache](#apache-arch-linux) blocks for real, in the same container with
Ubuntu's `apache2` 2.4.58, started unprivileged (as `nobody`, high ports on 127.0.0.1) from a small `httpd.conf` of its
own in Arch's layout: a `ServerRoot` with `modules/` and `conf/extra/`, a broader `<Directory>` with `Indexes` on (as
Arch's default has), a `mime.types` without `.wasm`, and the guide's module lines, taken as written. `quake2.conf` and
`quake2-ssl.conf` are the guide's two blocks with only the ports, the paths, the certificate's directory and the relay's
port replaced; the certificate is a self-signed one in Let's Encrypt's layout. It checks that `apachectl configtest`
says "Syntax OK"; serves the package through Apache's HTTPS virtual host, with `config.js` set to `wss://` through
Apache's `/vnet` proxy; runs the guide's `curl` checks through Apache (`101` for the page's origin, `403` for another);
and checks the content types (`application/wasm`, `text/javascript`), gzip, `no-cache` on the page's files and
`max-age=86400` on the demo archive, no `Cross-Origin-*` headers, no listing of a directory (`403`), the port-80
redirect (`301` to the page's own host name whatever the `Host` header says, and the challenge path left alone), that
no Apache process holds a UDP socket, and that the proxy accepts a request that carries its own `X-Forwarded-For`;
then `deploy.js` hosts and joins from two Chromium pages through Apache (certificate errors ignored) and the native
client joins. (By hand, once: Apache puts the client's address after whatever `X-Forwarded-For` the client sent, which
is the entry the relay reads.) A broken copy of the Apache blocks fails it: without `upgrade=websocket` the `101` check,
the hosting and the configuration check fail; without the `.wasm` `AddType` the content-type check fails; without
`Options -Indexes` the listing check fails; with another `Cache-Control` the header checks fail.

Not checked, and the reason: a real domain and a real certificate (so Caddy's and nginx's configurations, which no
test runs (neither is installed), Apache's `SSLCertificateFile` against a real certificate, certbot (its commands, the
renewal timer and hook), `pacman`, Arch's own package layout and default `httpd.conf` (the test's file only imitates it),
automatic TLS, `wss://`, WebTransport with a certificate from a CA, QUIC through a real network, a browser other than
Chromium), systemd itself (the unit's flags are run by hand and its lines are only checked as text; the sandbox
options are untried, as are `systemctl`, `install`/`useradd` of section 4 and the `scp` line), the native host command
line (only the join line runs), a reverse proxy's
forwarding of `X-Forwarded-For`, and a native player on another machine. Their blocks follow the relay's own README and the
relay's flags as `vnet-relay -h` lists them; run the [Check it](#6-check-it) steps on your own set-up.
