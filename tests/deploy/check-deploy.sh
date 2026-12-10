#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Follows doc/browser-port/deploy.md end to end, so that the guide cannot rot: the commands and files it shows are the
# ones this test runs (each fenced block after a "<!-- check-deploy: NAME -->" marker is taken from the guide by
# tests/deploy/block.py; only the placeholders, the ports and "sudo" are replaced).
#
#   tests/deploy/check-deploy.sh            # everything (2 to 3 minutes)
#   tests/deploy/check-deploy.sh --keep     # keep the work directory (printed at the end)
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
# (npm ci). Exit status: 0 pass, 1 fail, 2 bad set-up.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/../net/lib.sh"	# $root, $t_tmp, t_check, t_pids, clean-up of every process

keep=0
case "${1:-}" in
	--keep) keep=1; T_KEEP=1 ;;
	-h|--help) sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
	"") ;;
	*) echo "check-deploy.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
esac

guide="${DEPLOY_MD:-$root/doc/browser-port/deploy.md}"
export PATH="$PATH:/usr/local/go/bin"
cd "$root"
blk() { python3 -I "$root/tests/deploy/block.py" "$guide" "$1"; }
need() { [ -e "$1" ] || { echo "check-deploy.sh: $1 not found ($2)" >&2; exit 2; }; }
need build-web/release/quake2.wasm "scripts/build-wasm.sh"
need testdata/q2-314-demo-x86.exe "scripts/fetch-test-data.sh"
command -v go >/dev/null || { echo "check-deploy.sh: go not found" >&2; exit 2; }
command -v python3 >/dev/null && command -v node >/dev/null && command -v curl >/dev/null || { echo "check-deploy.sh: python3, node and curl are needed" >&2; exit 2; }
for n in package unpack local-trial config relay-build relay-trial relay-unit curl-checks desktop-join caddyfile nginx-site; do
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
t_note "static server"
site_port="$(free_tcp)"
text="$(blk local-trial | sed -e "s#/var/www/quake2#$site#g" -e "s#8000#$site_port#g")"
bash -c "$text" > "$work/static.log" 2>&1 &
t_pids+=($!)
for i in $(seq 1 50); do curl -s -o /dev/null "http://127.0.0.1:$site_port/index.html" && break; sleep 0.1; done
t_check "the plain static server serves the site" curl -sf -o /dev/null "http://127.0.0.1:$site_port/index.html"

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
run_block config "s#/var/www/quake2#$site#g" "s#sudo ##g" "s#wss://game\.example\.org/vnet#ws://game.example.org:$relay_http/vnet#g" > "$work/config.out" 2>&1
t_check "the guide's config.js edit succeeds" test $? -eq 0
t_check "the served copy now names the relay" grep -q "^ *relay: 'ws://game.example.org:$relay_http/vnet'," "$site/config.js"
t_check "testMode is still false in the served copy" grep -Eq 'testMode: *false' "$site/config.js"
cp "$site/config.js" "$site/config.js.before"
run_block config "s#/var/www/quake2#$site#g" "s#sudo ##g" "s#wss://game\.example\.org/vnet#ws://game.example.org:$relay_http/vnet#g" > "$work/config2.out" 2>&1
t_check "the guide's config.js edit run a second time succeeds and changes nothing (idempotent)" bash -c 'cmp -s "$1" "$1.before"' _ "$site/config.js"
t_check "the repository's template is untouched (relay: '')" grep -Eq "^ *relay: ''" "$root/web/config.js"

# ---- 6. the guide's checks ----------------------------------------------------------------------------------------------
t_note "curl checks"
run_block curl-checks "s#https://game\.example\.org/vnet#http://127.0.0.1:$relay_http/vnet#g" "s#Origin: https://game\.example\.org#Origin: http://game.example.org:$site_port#g" \
	"s#https://game\.example\.org/#http://127.0.0.1:$site_port/#g" > "$work/curl.out" 2>&1
t_check "the guide's curl checks run" test $? -eq 0
t_check "quake2.wasm is served as application/wasm" grep -qi '^content-type: application/wasm' "$work/curl.out"
t_check "config.js shows the relay and testMode false" bash -c "grep -q \"relay: 'ws://game.example.org:$relay_http/vnet'\" \"\$1\" && grep -q 'testMode: false' \"\$1\"" _ "$work/curl.out"
t_check "MANIFEST.txt is served and names the version" grep -q "^Yamagi Quake II, browser port: static site, version $version" "$work/curl.out"
t_check "the relay accepts the page's origin (101 Switching Protocols)" grep -q '^HTTP/1.1 101 ' "$work/curl.out"
t_check "the relay refuses another site's origin (403)" grep -q '^HTTP/1.1 403 ' "$work/curl.out"
t_check "license.txt (the demo's licence) is served beside the archive" curl -sf -o /dev/null "http://127.0.0.1:$site_port/license.txt"
t_check "the relay's /healthz answers ok" bash -c '[ "$(curl -s "http://127.0.0.1:$1/healthz")" = ok ]' _ "$relay_http"
t_check "the relay's /stats answers on its own private port, not on the public one" bash -c 'curl -sf "http://127.0.0.1:$1/stats" | grep -q "\"rooms\"" && ! curl -sf "http://127.0.0.1:$2/stats" | grep -q "\"rooms\""' _ "$relay_stats" "$relay_http"
t_check "the Caddyfile block forwards /vnet and sets no-cache" bash -c 'grep -q "reverse_proxy /vnet 127.0.0.1:8080" <<<"$1" && grep -q "no-cache" <<<"$1"' _ "$(blk caddyfile)"
t_check "the nginx block forwards /vnet with the upgrade headers and sets no-cache" bash -c 'grep -q "location /vnet" <<<"$1" && grep -q "Upgrade" <<<"$1" && grep -q "no-cache" <<<"$1"' _ "$(blk nginx-site)"

# ---- 7. the page, two players and a native one -------------------------------------------------------------------------
t_note "browser: host and join through the deployed site"
nargs="$(blk desktop-join | head -1 | sed -e 's/ *#.*$//' -e 's#^release/quake2 ##' -e 's#-datadir testdata ##' -e "s#game\.example\.org:7777#127.0.0.1:$relay_udp#" -e 's#room:CODE#room:@CODE@#' -e 's#  *#\n#g' | grep -v '^$' | node -e 'const l=require("fs").readFileSync(0,"utf8").split("\n").filter(Boolean);console.log(JSON.stringify(l))')"
t_check "the guide's native command line is the one handed to the client" bash -c 'grep -q "net_relay_udp" <<<"$1" && grep -q "@CODE@" <<<"$1"' _ "$nargs"
SITE="http://game.example.org:$site_port/" RELAY_UDP="127.0.0.1:$relay_udp" NATIVE_ARGS="$nargs" node "$root/tests/deploy/deploy.js" > "$work/deploy-js.out" 2>&1 < /dev/null
rc=$?
cat "$work/deploy-js.out"
t_check "the browser checks (tests/deploy/deploy.js) pass" test "$rc" -eq 0
t_check "the relay saw rooms created and left (its log)" grep -q "room" "$relay_log"
t_check "the relay's WebSocket count returned to zero after the pages closed" bash -c 'for i in $(seq 1 100); do curl -s "http://127.0.0.1:$1/stats" | grep -q "\"websockets\":0" && exit 0; sleep 0.1; done; exit 1' _ "$relay_stats"

t_result
