#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Follows doc/browser-port/deploy.md end to end, so that the guide cannot rot: the commands and files it shows are the
# ones this test runs (each fenced block after a "<!-- check-deploy: NAME -->" marker is taken from the guide by
# tests/deploy/block.py; only the placeholders, the ports and "sudo" are replaced).
#
#   tests/deploy/check-deploy.sh            # everything (2 to 3 minutes)
#   tests/deploy/check-deploy.sh --keep     # keep the work directory (printed at the end)
#   tests/deploy/check-deploy.sh --server apache   # the Apache section instead of the plain static server (below)
#
# What it does: packs the release (scripts/package-release.sh --with-demo, the demo archive taken from testdata/
# through DEMO_EXE: no download), checks the package (the files, no game data, the checksums, reproducible), unpacks it
# as the guide does into a scratch directory, serves that with Python's plain http.server (no test server, no testdata
# mount), builds the relay with the guide's line and runs it with the flags of the guide's systemd unit (the
# page's host:port as -origins), sets the relay in the served copy of config.js with the guide's sed line, runs the
# guide's curl checks (the relay answers 101 for the page's origin and 403 for another), then tests/deploy/deploy.js
# opens the page in Chromium under a host name that is not loopback: ?test=1 does nothing, the demo downloads through
# the page, one page hosts, a second joins by the invite link, and a native client (the guide's command line) joins
# too. DEPLOY_MD=FILE runs another copy of the guide (the failure proofs). Needs scripts/build-wasm.sh,
# scripts/build-native.sh (the native client, optional), scripts/fetch-test-data.sh, Go, Python 3 and Playwright
# (npm ci). Exit status: 0 pass, 1 fail, 2 bad set-up, 77 skipped (--server apache without Apache installed: a skip
# is never a pass).
#
# --server apache: the guide's Apache blocks (apache-modules, apache-site, apache-site-ssl) are run for real. An unprivileged
# Apache (apache2 or httpd, as nobody, in the foreground, high ports on 127.0.0.1) starts from a small httpd.conf of
# the test's in Arch's layout (ServerRoot with modules/, conf/extra/, run/, an own mime.types without .wasm, and a
# broader <Directory> with Indexes, as Arch's default has); the guide's module lines are included as written, and
# quake2.conf and quake2-ssl.conf are the guide's blocks with only the ports, the paths and the relay's port replaced; the
# certificate is a self-signed one in Let's Encrypt's layout. The page is served over https through Apache, the relay's
# WebSocket is proxied by Apache (wss://), the curl checks and Chromium (certificate errors ignored) go through it, and
# the headers, the port-80 redirect, the missing directory listing and the absence of any UDP socket are checked.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../net/lib.sh"	# $root, $t_tmp, t_check, t_pids, clean-up of every process

keep=0 server=static
while [ $# -gt 0 ]; do
	case "$1" in
		--keep) keep=1; T_KEEP=1 ;;
		--server) server="${2:-}"; shift; case "$server" in static|apache) ;; *) echo "check-deploy.sh: --server is static or apache" >&2; exit 2 ;; esac ;;
		-h|--help) sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "check-deploy.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
	shift
done

guide="${DEPLOY_MD:-$root/doc/browser-port/deploy.md}"
export PATH="$PATH:/usr/local/go/bin"
cd "$root"
httpd=""
if [ "$server" = apache ]; then
	for b in apache2 httpd; do
		for d in "" /usr/sbin/ /usr/local/sbin/; do command -v "$d$b" > /dev/null 2>&1 && { httpd="$(command -v "$d$b")"; break 2; }; done
	done
	[ -n "$httpd" ] || { echo "SKIPPED: no Apache here (apache2 or httpd not installed; apt-get install apache2, or pacman -S apache), so the guide's Apache section was NOT tested"; exit 77; }
	command -v openssl > /dev/null || { echo "check-deploy.sh: --server apache needs openssl" >&2; exit 2; }
	id nobody > /dev/null 2>&1 || { echo "check-deploy.sh: --server apache needs the user nobody" >&2; exit 2; }
fi
blk() { python3 -I "$root/tests/deploy/block.py" "$guide" "$1"; }
need() { [ -e "$1" ] || { echo "check-deploy.sh: $1 not found ($2)" >&2; exit 2; }; }
need build-web/release/quake2.wasm "scripts/build-wasm.sh"
need testdata/q2-314-demo-x86.exe "scripts/fetch-test-data.sh"
command -v go >/dev/null || { echo "check-deploy.sh: go not found" >&2; exit 2; }
command -v python3 >/dev/null && command -v node >/dev/null && command -v curl >/dev/null || { echo "check-deploy.sh: python3, node and curl are needed" >&2; exit 2; }
for n in package unpack local-trial config relay-build relay-trial relay-unit curl-checks desktop-join caddyfile nginx-site apache-modules apache-site apache-site-ssl; do
	blk "$n" > /dev/null || { echo "check-deploy.sh: the guide has no block '$n'" >&2; exit 2; }
done

work="$t_tmp/deploy"
site="$work/var-www-quake2"
mkdir -p "$work"
run_block() {	# NAME [sed expressions...]: the block, with the substitutions, run with bash -e in the repository
	local name="$1"; shift
	local text args=()
	text="$(blk "$name")" || return 1
	for e in "$@"; do args+=(-e "$e"); done
	[ ${#args[@]} -gt 0 ] && text="$(printf '%s\n' "$text" | sed "${args[@]}")"
	printf '%s\n' "$text" > "$work/block-$name.sh"
	bash -e "$work/block-$name.sh"
}
free_tcp() { python3 -I -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])'; }

# ---- 1. package ----------------------------------------------------------------------------------------------------
t_note "package"
pkg_out="$(DEMO_EXE="$root/testdata/q2-314-demo-x86.exe" run_block package "s#scripts/package-release\.sh#& --out $work/dist#" 2> "$work/package.err")"
pkg_rc=$?
t_check "the guide's package command succeeds" test "$pkg_rc" -eq 0
tarball="$(printf '%s\n' "$pkg_out" | tail -1)"
t_check "it printed the tarball's path, and the file and its .sha256 are there" test -f "$tarball" -a -f "$tarball.sha256"
[ -f "$tarball" ] || { cat "$work/package.err" >&2; t_result; }
(cd "$(dirname "$tarball")" && sha256sum -c "$(basename "$tarball").sha256" > /dev/null 2>&1)
t_check "the tarball matches its .sha256" test $? -eq 0
version="$(basename "$tarball" .tar.gz)"; version="${version#yquake2-browser-}"
list="$(tar -tzf "$tarball")"
for f in index.html page.js lobby.js data.js config.js quake2.js quake2.wasm baseq2/game.wasm q2-314-demo-x86.exe license.txt LICENSE MANIFEST.txt SHA256SUMS; do
	t_check "the package has $f" grep -qx "yquake2-browser-$version/$f" <<<"$list"
done
t_check "the package has no game data besides the demo archive (no .pak .pkz .pk3 .wad .bsp, no testdata)" \
	bash -c '! grep -Eiq "\.(pak|pkz|pk3|wad|bsp)$|testdata" <<<"$1"' _ "$list"
t_check "every file is under the one top directory" bash -c '! grep -vq "^yquake2-browser-$1/" <<<"$2"' _ "$version" "$list"
DEMO_EXE="$root/testdata/q2-314-demo-x86.exe" scripts/package-release.sh --with-demo --version "$version" --out "$work/again" > /dev/null 2>&1
t_check "packaging the same build again gives the same bytes" cmp -s "$tarball" "$work/again/$(basename "$tarball")"
t_check "the demo archive in the package is the unmodified one" bash -c 'tar -xzOf "$1" "yquake2-browser-$2/q2-314-demo-x86.exe" | cmp -s - "$3"' _ "$tarball" "$version" "$root/testdata/q2-314-demo-x86.exe"

# ---- 2. unpack ----------------------------------------------------------------------------------------------------
t_note "unpack"
( cd "$work" && run_block unpack "s#/var/www/quake2#$site#g" "s#sudo ##g" "s#/tmp/yquake2-browser-VERSION\.tar\.gz#$tarball#g" ) > "$work/unpack.out" 2>&1
t_check "the guide's unpack commands succeed and sha256sum -c accepts every file" test $? -eq 0
t_check "the site directory has the page, the engine, the game and the demo" test -f "$site/index.html" -a -f "$site/quake2.wasm" -a -f "$site/baseq2/game.wasm" -a -f "$site/q2-314-demo-x86.exe"
t_check "the template config.js names no relay and testMode is false" bash -c "grep -Eq \"^ *relay: ''\" \"\$1\" && grep -Eq 'testMode: *false' \"\$1\"" _ "$site/config.js"
t_check "the packaged config.js is the repository's template" cmp -s "$site/config.js" "$root/web/config.js"

# ---- 3. the static server (the guide's local trial) ---------------------------------------------------------------------
site_port="$(free_tcp)"	# the page's port (https with --server apache)
if [ "$server" = static ]; then
	t_note "static server"
	text="$(blk local-trial | sed -e "s#/var/www/quake2#$site#g" -e "s#8000#$site_port#g")"
	bash -c "$text" > "$work/static.log" 2>&1 &
	t_pids+=($!)
	for i in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$site_port/index.html" && break; sleep 0.1; done
	t_check "the plain static server serves the site" curl -sf -o /dev/null "http://127.0.0.1:$site_port/index.html"
fi

# ---- 4. the relay, with the flags of the guide's unit ----------------------------------------------------------------
t_note "relay"
run_block relay-build 's#\$PWD/build/relay/#'"$work"'/relay/#g' 's#--out build/relay/#--out '"$work"'/relay/#' > "$work/relay-build.out" 2>&1
t_check "the guide's relay build lines succeed" test $? -eq 0
t_check "the cross-compiled relay is a Linux executable" bash -c 'head -c 4 "$1" | grep -q ELF' _ "$work/relay/vnet-relay-linux-amd64"
run_block relay-trial "s#^vnet-relay #timeout 3 $work/relay/vnet-relay #" > "$work/relay-trial.out" 2>&1
t_check "the guide's trial line starts the relay: it prints a LISTEN line and runs until stopped (timeout, status 124)" bash -c 'grep -q "^LISTEN " "$1"' _ "$work/relay-trial.out"
unit="$(blk relay-unit)"
execline="$(printf '%s\n' "$unit" | sed -n '/^ExecStart=/,/[^\\]$/p' | sed 's/\\$//' | tr '\n' ' ' | sed 's/^ExecStart=//')"
t_check "the unit runs the relay with -origins, not *, and its HTTP and stats listeners on 127.0.0.1" \
	bash -c 'grep -Eq -- "-origins [A-Za-z]" <<<"$1" && ! grep -Eq -- "-origins \*" <<<"$1" && grep -Eq -- "-http 127\.0\.0\.1:" <<<"$1" && grep -Eq -- "-stats 127\.0\.0\.1:" <<<"$1"' _ "$execline"
t_check "the unit runs as its own user, with Restart= and NoNewPrivileges=" bash -c 'grep -q "^User=vnet-relay" <<<"$1" && grep -q "^Restart=" <<<"$1" && grep -q "^NoNewPrivileges=yes" <<<"$1"' _ "$unit"
t_check "the unit has the hardening lines (no capabilities, private devices, kernel protection, address families, syscall filter)" bash -c 'for k in "CapabilityBoundingSet=$" PrivateDevices=yes ProtectKernelTunables=yes ProtectKernelModules=yes ProtectControlGroups=yes "RestrictAddressFamilies=AF_INET AF_INET6$" LockPersonality=yes SystemCallFilter=@system-service; do grep -q "^$k" <<<"$1" || { echo "missing $k"; exit 1; }; done' _ "$unit"
cmd="$(printf '%s\n' "$execline" | sed -e "s#/usr/local/bin/vnet-relay#$work/relay/vnet-relay#" -e 's#-udp :7777#-udp 127.0.0.1:0#' -e 's#-http 127\.0\.0\.1:8080#-http 127.0.0.1:0#' \
	-e 's#-stats 127\.0\.0\.1:8081#-stats 127.0.0.1:0#' -e "s#-origins game\.example\.org#-origins game.example.org:$site_port#")"
t_check "the guide's relay command line (with the test's ports and the page's origin) is what runs" bash -c '[ "$(grep -o "127.0.0.1:0" <<<"$1" | wc -l)" = 3 ] && grep -q -- "-origins game.example.org:$2" <<<"$1"' _ "$cmd" "$site_port"
bash -c "exec $cmd" > "$work/relay.log" 2>&1 &
t_pids+=($!)
relay_log="$work/relay.log"
t_wait_for "$relay_log" '^LISTEN ' 10
line="$(grep '^LISTEN ' "$relay_log" | head -1)"
relay_udp="$(sed -n 's/^LISTEN udp=[^ ]*:\([0-9][0-9]*\) .*/\1/p' <<<"$line")"
relay_http="$(sed -n 's/.* http=[^ ]*:\([0-9][0-9]*\) .*/\1/p' <<<"$line")"
relay_stats="$(sed -n 's/.* stats=[^ ]*:\([0-9][0-9]*\) .*/\1/p' <<<"$line")"
t_check "the relay is up (UDP $relay_udp, HTTP $relay_http, stats $relay_stats)" test -n "$relay_udp" -a -n "$relay_http" -a -n "$relay_stats"
[ -n "$relay_http" ] || { cat "$relay_log" >&2; t_result; }

# ---- 5. config.js of the deployed copy ---------------------------------------------------------------------------------
t_note "config.js"
relay_url="ws://game.example.org:$relay_http/vnet"	# the page's relay: the relay itself, or Apache's /vnet (wss, the guide's own scheme)
[ "$server" = apache ] && relay_url="wss://game.example.org:$site_port/vnet"
run_block config "s#/var/www/quake2#$site#g" "s#sudo ##g" "s#wss://game\.example\.org/vnet#$relay_url#g" > "$work/config.out" 2>&1
t_check "the guide's config.js edit succeeds" test $? -eq 0
t_check "the served copy now names the relay" grep -q "^ *relay: '$relay_url'," "$site/config.js"
t_check "testMode is still false in the served copy" grep -Eq 'testMode: *false' "$site/config.js"
cp "$site/config.js" "$site/config.js.before"
run_block config "s#/var/www/quake2#$site#g" "s#sudo ##g" "s#wss://game\.example\.org/vnet#$relay_url#g" > "$work/config2.out" 2>&1
t_check "the guide's config.js edit run a second time succeeds and changes nothing (idempotent)" bash -c 'cmp -s "$1" "$1.before"' _ "$site/config.js"
t_check "the repository's template is untouched (relay: '')" grep -Eq "^ *relay: ''" "$root/web/config.js"

# ---- 5b. Apache (--server apache): the guide's blocks, run for real ----------------------------------------------------
if [ "$server" = apache ]; then
	t_note "Apache ($("$httpd" -v | head -1 | sed 's/^Server version: //'))"
	a="$work/httpd"		# ServerRoot, in Arch's layout: conf/, conf/extra/, modules/, logs/, run/
	le="$work/letsencrypt/live/game.example.org"
	http_port="$(free_tcp)"
	mkdir -p "$a/conf/extra" "$a/logs" "$a/run" "$a/srv-http" "$le"
	for m in /usr/lib/apache2/modules /usr/lib/httpd/modules /usr/lib64/httpd/modules; do [ -d "$m" ] && { ln -s "$m" "$a/modules"; break; }; done
	[ -e "$a/modules" ] || { echo "check-deploy.sh: no Apache modules directory found" >&2; exit 2; }
	openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj /CN=game.example.org -addext subjectAltName=DNS:game.example.org \
		-keyout "$le/privkey.pem" -out "$le/fullchain.pem" > /dev/null 2>&1
	chmod 644 "$le"/*.pem
	printf 'text/html\t\t\thtml htm\napplication/javascript\tjs\ntext/css\t\t\tcss\ntext/plain\t\t\ttxt\n' > "$a/conf/mime.types"	# no wasm: the guide must say it
	echo "<html>the server's default root</html>" > "$a/srv-http/index.html"
	mkconf() {	# FILE with-ssl(0/1): the test's httpd.conf, with the 443 file included or not
	{
		echo "# The test's small httpd.conf in Arch's layout (not Arch's full default file)."
		echo "ServerRoot \"$a\""
		echo "Listen 127.0.0.1:$http_port"
		builtin="$("$httpd" -l)"	# Arch's httpd loads these as shared modules; Debian's has some built in
		for m in mpm_event authz_core log_config dir autoindex; do grep -q "mod_$m.c" <<<"$builtin" || echo "LoadModule ${m}_module modules/mod_$m.so"; done
		blk apache-modules
		echo "PidFile \"$a/run/httpd-$2.pid\""
		echo "DefaultRuntimeDir \"$a/run\""
		echo "ErrorLog \"$a/logs/error_log\""
		echo "LogLevel warn"
		echo "TypesConfig \"$a/conf/mime.types\""
		echo "ServerName game.example.org"
		echo "<Directory />"
		echo "    AllowOverride none"
		echo "    Require all denied"
		echo "</Directory>"
		echo "DocumentRoot \"$a/srv-http\""
		echo "# as Arch's default: only /srv/http (here srv-http) is granted, with listings on"
		echo "<Directory \"$a/srv-http\">"
		echo "    Options Indexes FollowSymLinks"
		echo "    AllowOverride none"
		echo "    Require all granted"
		echo "</Directory>"
		echo "# an admin's broad Options (no Require: access to the site must come from the guide), which the guide must keep off listings"
		echo "<Directory \"$work\">"
		echo "    Options Indexes FollowSymLinks"
		echo "</Directory>"
		echo "DirectoryIndex index.html"
		echo "Include conf/extra/quake2.conf"
		[ "$2" = 1 ] && echo "Include conf/extra/quake2-ssl.conf"
	} > "$1"
	}
	# the guide's blocks: only the ports, the paths and the relay's port are replaced
	blk apache-site | sed -e "s#\*:80>#127.0.0.1:$http_port>#" -e "s#/var/www/quake2#$site#g" \
		-e "s#https://game\.example\.org%#https://game.example.org:$site_port%#" > "$a/conf/extra/quake2.conf"
	blk apache-site-ssl | sed -e "s#^Listen 443#Listen 127.0.0.1:$site_port#" -e "s#\*:443>#127.0.0.1:$site_port>#" -e "s#/var/www/quake2#$site#g" \
		-e "s#/etc/letsencrypt/live/game\.example\.org/#$le/#g" -e "s#/run/httpd/#$a/run/#g" \
		-e "s#127\.0\.0\.1:8080/vnet#127.0.0.1:$relay_http/vnet#g" > "$a/conf/extra/quake2-ssl.conf"
	t_check "the substitutions changed only what they should: the port-80 file has the test's port and the redirect names the https port" \
		bash -c 'grep -q "<VirtualHost 127.0.0.1:$1>" "$3" && grep -q "https://game.example.org:$2%{REQUEST_URI}" "$3" && grep -q "ProxyPass  *\/vnet http://127.0.0.1:$4/vnet upgrade=websocket" "$5"' _ "$http_port" "$site_port" "$a/conf/extra/quake2.conf" "$relay_http" "$a/conf/extra/quake2-ssl.conf"
	mkconf "$a/conf/httpd-80.conf" 0; mkconf "$a/conf/httpd.conf" 1
	chown -R nobody "$a/run" "$a/logs"
	nobody_gid="$(id -g nobody)"
	apache_run() { local c="$1"; shift; setpriv --reuid=nobody --regid="$nobody_gid" --clear-groups "$httpd" -f "$a/conf/$c" "$@"; }
	# a CA's challenge file, as certbot's webroot method writes it
	mkdir -p "$site/.well-known/acme-challenge"; echo "token-$RANDOM.thumbprint" > "$site/.well-known/acme-challenge/tok"
	acme_ok() { [ "$(curl -s --noproxy '*' -H 'Host: game.example.org' "http://127.0.0.1:$http_port/.well-known/acme-challenge/tok")" = "$(cat "$site/.well-known/acme-challenge/tok")" ]; }
	# the guide's order: Apache first runs with the port-80 file alone (quake2-ssl.conf does not exist yet), where certbot gets the certificate
	apache_run httpd-80.conf -DFOREGROUND > "$work/apache80.out" 2>&1 &
	a80=$!; t_pids+=($a80)
	for i in $(seq 1 100); do [ -f "$a/run/httpd-0.pid" ] && break; sleep 0.1; done
	t_check "with the port-80 file alone, the CA's challenge file is served (200, its exact content: certbot's webroot step)" acme_ok
	kill "$(cat "$a/run/httpd-0.pid")"; wait "$a80" 2>/dev/null; for i in $(seq 1 100); do curl -s -o /dev/null "http://127.0.0.1:$http_port/" || break; sleep 0.1; done
	t="$(apache_run httpd.conf -t 2>&1)"
	echo "$t" | sed 's/^/    /'
	t_check "configtest of the guide's modules and both site blocks: Syntax OK" bash -c 'grep -q "Syntax OK" <<<"$1"' _ "$t"
	apache_run httpd.conf -DFOREGROUND > "$work/apache.out" 2>&1 &
	t_pids+=($!)
	for i in $(seq 1 100); do curl -sk -o /dev/null "https://127.0.0.1:$site_port/" && break; sleep 0.1; done
	t_check "Apache is up (https on 127.0.0.1:$site_port, http on $http_port, running as nobody)" curl -sk -o /dev/null "https://127.0.0.1:$site_port/index.html"
	[ -f "$a/run/httpd-1.pid" ] || { cat "$work/apache.out" "$a/logs/error_log" >&2; t_result; }
fi

# ---- 6. the guide's checks ----------------------------------------------------------------------------------------------
t_note "curl checks"
site_url() { if [ "$server" = apache ]; then echo "https://$1:$site_port/"; else echo "http://$1:$site_port/"; fi; }
if [ "$server" = apache ]; then
	# through Apache: the guide's own URLs with the test's port; curl maps the host name and trusts the test's certificate
	run_block curl-checks "s#Origin: https://game\.example\.org#Origin: https://game.example.org:$site_port#g" "s#https://game\.example\.org/#https://game.example.org:$site_port/#g" \
		"s#^curl #curl -k --noproxy '*' --resolve game.example.org:$site_port:127.0.0.1 #" > "$work/curl.out" 2>&1
else
	run_block curl-checks "s#https://game\.example\.org/vnet#http://127.0.0.1:$relay_http/vnet#g" "s#Origin: https://game\.example\.org#Origin: http://game.example.org:$site_port#g" \
		"s#https://game\.example\.org/#http://127.0.0.1:$site_port/#g" > "$work/curl.out" 2>&1
fi
t_check "the guide's curl checks run" test $? -eq 0
t_check "quake2.wasm is served as application/wasm" grep -qi '^content-type: application/wasm' "$work/curl.out"
t_check "config.js shows the relay and testMode false" bash -c "grep -q \"relay: '$relay_url'\" \"\$1\" && grep -q 'testMode: false' \"\$1\"" _ "$work/curl.out"
t_check "MANIFEST.txt is served and names the version" grep -q "^Yamagi Quake II, browser port: static site, version $version" "$work/curl.out"
t_check "the relay accepts the page's origin (101 Switching Protocols)" grep -q '^HTTP/1.1 101 ' "$work/curl.out"
t_check "the relay refuses another site's origin (403)" grep -q '^HTTP/1.1 403 ' "$work/curl.out"
t_check "license.txt (the demo's licence) is served beside the archive" curl -skf -o /dev/null "$(site_url 127.0.0.1)license.txt"
t_check "the relay's /healthz answers ok" bash -c '[ "$(curl -s "http://127.0.0.1:$1/healthz")" = ok ]' _ "$relay_http"
t_check "the relay's /stats answers on its own private port, not on the public one" bash -c 'curl -sf "http://127.0.0.1:$1/stats" | grep -q "\"rooms\"" && ! curl -sf "http://127.0.0.1:$2/stats" | grep -q "\"rooms\""' _ "$relay_stats" "$relay_http"
t_check "the Caddyfile block forwards /vnet and sets no-cache" bash -c 'grep -q "reverse_proxy /vnet 127.0.0.1:8080" <<<"$1" && grep -q "no-cache" <<<"$1"' _ "$(blk caddyfile)"
t_check "the nginx block forwards /vnet with the upgrade headers and sets no-cache" bash -c 'grep -q "location /vnet" <<<"$1" && grep -q "Upgrade" <<<"$1" && grep -q "no-cache" <<<"$1"' _ "$(blk nginx-site)"

if [ "$server" = apache ]; then
	t_note "Apache: headers, redirect, listings, UDP"
	base="$(site_url game.example.org)"
	hc() { curl -sk --noproxy "*" --resolve "game.example.org:$site_port:127.0.0.1" "$@"; }	# through Apache's TLS virtual host
	hdr() { hc -sI -H 'Accept-Encoding: gzip' "$base$1" | tr -d '\r'; }
	H_wasm="$(hdr quake2.wasm)"; H_js="$(hdr quake2.js)"; H_html="$(hdr index.html)"; H_exe="$(hdr q2-314-demo-x86.exe)"; H_cfg="$(hdr config.js)"
	t_check "quake2.wasm: application/wasm, gzip-compressed, no-cache" bash -c 'grep -qi "^content-type: application/wasm" <<<"$1" && grep -qi "^content-encoding: gzip" <<<"$1" && grep -qi "^cache-control: no-cache" <<<"$1"' _ "$H_wasm"
	t_check "quake2.js: text/javascript, gzip-compressed, no-cache" bash -c 'grep -qi "^content-type: text/javascript" <<<"$1" && grep -qi "^content-encoding: gzip" <<<"$1" && grep -qi "^cache-control: no-cache" <<<"$1"' _ "$H_js"
	t_check "index.html is gzip-compressed, index.html and config.js are no-cache (revalidated)" bash -c 'grep -qi "^cache-control: no-cache" <<<"$1" && grep -qi "^cache-control: no-cache" <<<"$2" && grep -qi "^content-encoding: gzip" <<<"$1"' _ "$H_html" "$H_cfg"
	t_check "the demo archive: max-age=86400 (not no-cache), not compressed, application/octet-stream" bash -c 'grep -qi "^cache-control: public, max-age=86400" <<<"$1" && ! grep -qi "no-cache" <<<"$1" && ! grep -qi "^content-encoding" <<<"$1" && grep -qi "^content-type: application/octet-stream" <<<"$1"' _ "$H_exe"
	t_check "no Cross-Origin-Opener-Policy or Cross-Origin-Embedder-Policy on any of them" bash -c '! grep -qi "^cross-origin-" <<<"$1"' _ "$H_wasm$H_js$H_html$H_exe$H_cfg"
	code="$(hc -o "$work/listing.out" -w '%{http_code}' "${base}baseq2/")"
	t_check "no directory listing: /baseq2/ (a directory without an index) answers $code, not a listing" bash -c '[ "$1" = 403 ] && ! grep -qi "index of" "$2"' _ "$code" "$work/listing.out"
	t_check "the compressed wasm is the whole file (gunzip gives the unpacked file's bytes)" bash -c '[ "$(curl -sk --noproxy "*" --resolve "game.example.org:$1:127.0.0.1" -H "Accept-Encoding: gzip" "https://game.example.org:$1/quake2.wasm" | gunzip | cmp - "$2/quake2.wasm" && echo same)" = same ]' _ "$site_port" "$site"
	R_http="$(curl -s --noproxy "*" -o /dev/null -D - -H 'Host: game.example.org' "http://127.0.0.1:$http_port/index.html?x=1" | tr -d '\r')"
	t_check "port 80 redirects to https (301, Location with the page's host name and path)" bash -c 'grep -q "^HTTP/1.1 301" <<<"$1" && grep -qi "^location: https://game.example.org:$2/index.html?x=1" <<<"$1"' _ "$R_http" "$site_port"
	R_evil="$(curl -s --noproxy "*" -o /dev/null -D - -H 'Host: evil.example.net' "http://127.0.0.1:$http_port/p" | tr -d '\r')"
	t_check "the redirect ignores a foreign Host header (it goes to the page's own host name)" bash -c 'grep -qi "^location: https://game.example.org:$2/p" <<<"$1"' _ "$R_evil" "$site_port"
	t_check "port 80 serves the CA's challenge file as 200 with its exact content, not redirected, with both files included (renewals)" acme_ok
	t_check "a request that brings its own X-Forwarded-For still reaches the relay (101; which address the relay counts is not visible here)" bash -c 'curl -sik --noproxy "*" --resolve "game.example.org:$1:127.0.0.1" --http1.1 -N --max-time 3 "https://game.example.org:$1/vnet" -H "Connection: Upgrade" -H "Upgrade: websocket" -H "Sec-WebSocket-Version: 13" -H "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==" -H "Origin: https://game.example.org:$1" -H "X-Forwarded-For: 203.0.113.9" | head -1 | grep -q "^HTTP/1.1 101"' _ "$site_port"
	# no UDP socket in any Apache process: no HTTP/3, so UDP 443 stays free for the relay's WebTransport
	apache_pids="$(for p in $(t_descendants "${t_pids[-1]}"); do echo "$p"; done)"
	udp_held="$(python3 -I - $apache_pids <<'PY'
import os, sys
inodes = set()
for f in ("/proc/net/udp", "/proc/net/udp6"):
    if not os.path.exists(f): continue
    for line in open(f).read().split("\n")[1:]:
        c = line.split()
        if len(c) > 9: inodes.add(c[9])
tcp = set()
for f in ("/proc/net/tcp", "/proc/net/tcp6"):
    if not os.path.exists(f): continue
    for line in open(f).read().split("\n")[1:]:
        c = line.split()
        if len(c) > 9 and c[3] == "0A": tcp.add(c[9])
udp_n = tcp_n = 0
for pid in sys.argv[1:]:
    try: fds = os.listdir("/proc/%s/fd" % pid)
    except OSError: continue
    for fd in fds:
        try: l = os.readlink("/proc/%s/fd/%s" % (pid, fd))
        except OSError: continue
        if l.startswith("socket:["):
            i = l[8:-1]
            udp_n += i in inodes
            tcp_n += i in tcp
print("udp=%d tcp_listen=%d" % (udp_n, tcp_n))
PY
)"
	echo "    Apache's sockets: $udp_held"
	t_check "Apache holds no UDP socket (no HTTP/3: UDP 443 is free for the relay's -wt), and does listen on TCP" bash -c '[ "$(sed "s/ .*//" <<<"$1")" = udp=0 ] && ! grep -q "tcp_listen=0" <<<"$1"' _ "$udp_held"
	t_check "Apache's error log has no error-level lines" bash -c '! grep -E "\[(error|crit|alert|emerg)\]" "$1"' _ "$a/logs/error_log"
fi

# ---- 7. the page, two players and a native one -------------------------------------------------------------------------
t_note "browser: host and join through the deployed site"
nargs="$(blk desktop-join | head -1 | sed -e 's/ *#.*$//' -e 's#^release/quake2 ##' -e 's#-datadir testdata ##' -e "s#game\.example\.org:7777#127.0.0.1:$relay_udp#" -e 's#room:CODE#room:@CODE@#' -e 's#  *#\n#g' | grep -v '^$' | node -e 'const l=require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean);console.log(JSON.stringify(l))')"
t_check "the guide's native command line is the one handed to the client" bash -c 'grep -q "net_relay_udp" <<<"$1" && grep -q "@CODE@" <<<"$1"' _ "$nargs"
SITE="$(site_url game.example.org)" IGNORE_CERT="$([ "$server" = apache ] && echo 1)" RELAY_UDP="127.0.0.1:$relay_udp" NATIVE_ARGS="$nargs" node "$root/tests/deploy/deploy.js" > "$work/deploy-js.out" 2>&1 < /dev/null
rc=$?
cat "$work/deploy-js.out"
t_check "the browser checks (tests/deploy/deploy.js) pass" test "$rc" -eq 0
t_check "the relay saw rooms created and left (its log)" grep -q "room" "$relay_log"
t_check "the relay's WebSocket count returned to zero after the pages closed" bash -c 'for i in $(seq 1 100); do curl -s "http://127.0.0.1:$1/stats" | grep -q "\"websockets\":0" && exit 0; sleep 0.1; done; exit 1' _ "$relay_stats"

t_result
