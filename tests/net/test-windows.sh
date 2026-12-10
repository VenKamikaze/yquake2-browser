#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# The Windows build (scripts/build-windows.sh) run under Wine: the networking unit tests, q2ded.exe on
# the demo data joined by the Linux q2probe over plain UDP and through a local vnet relay, the
# addons' game.dll, and the client joining a room of the Linux q2ded.
#
#   tests/net/test-windows.sh              # every case
#   tests/net/test-windows.sh --only RE    # the cases whose name matches
#   tests/net/test-windows.sh --keep       # keep the logs (printed at the end)
#
# Cases, in this order (q2ded.exe and q2ded use the default port 27910, which must be free):
#   unit         the C unit tests of scripts/test-native-unit.sh (fragmentation shim, SHA-256, MD5,
#                the shim over vnet's loopback with impairment, seeds 1-4), cross-compiled with
#                MinGW-w64 (-Wall -Wextra -Werror) and run under Wine (skipped, said so, without
#                MinGW-w64)
#   plain        WIN_DIR/vnet: q2ded.exe +map demo1 without a relay; q2probe joins over
#                UDP 127.0.0.1:27910, loads the level (configstrings, baselines, begin) and gets
#                its first frame; "rcon quit" ends q2ded.exe with status 0
#   room         WIN_DIR/vnet: q2ded.exe with net_relay_udp hosts a relay room; q2probe
#                joins it by the printed code, loads the level, and sends a 1304-byte rcon packet
#                (two fragments, put together by the Windows server: it logs the whole line and
#                answers); "rcon quit" through the room ends q2ded.exe with status 0
#   client       WIN_DIR/vnet: the client yquake2.exe (software renderer, no sound) under
#                Xvfb joins a room the Linux q2ded (release/q2ded) hosts, with "connect room:CODE";
#                the server sees it enter the game. Skipped, said so, without xvfb-run or
#                release/q2ded
#   addons       WIN_DIR/vnet: for each of ctf, xatrix, rogue built (--addons), q2ded.exe
#                +set game NAME +map demo1 starts that game.dll and spawns the map (on the demo's
#                baseq2 data); "rcon quit" ends it with status 0 (skipped, said so, when none is built)
#   plain-novnet the plain case with WIN_DIR/novnet (WITH_VNET=no); with net_relay_udp
#                set it still makes no room
#
# Needs Wine (64 bit), the build (scripts/build-windows.sh --both [--addons]), the demo data
# (scripts/fetch-test-data.sh) and the relay (scripts/build-relay.sh, built when missing). Without
# Wine or the build it prints SKIPPED and exits 77. Each run makes a Wine prefix of its own in the
# test's directory and stops its wineserver at the end. q2ded.exe gets a pseudo terminal
# (script(1)): Windows' q2ded reads its console and stops when there is none; what it prints is
# read from its qconsole.log (logfile 2). WIN_DIR (default <repo>/build-windows/x86_64-w64-mingw32) is
# the build.
# Exit status: 0 pass, 1 fail, 2 bad set-up, 77 skipped.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

only=""
while [ $# -gt 0 ]; do
	case "$1" in
		--only) only="${2:?}"; shift 2 ;;
		--keep) T_KEEP=1; shift ;;
		-h|--help) sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
	esac
done
want() { [ -z "$only" ] || [[ "$1" =~ $only ]]; }
has() { grep -qaE -- "$2" "$1" 2>/dev/null; }
# srv_has REGEX: q2ded.exe's log has a line matching REGEX (Windows writes it with CR LF)
srv_has() { tr -d '\r' < "$srv_log" 2>/dev/null | grep -qaE -- "$1"; }

win_dir="${WIN_DIR:-$root/build-windows/x86_64-w64-mingw32}"
skip() { echo "SKIPPED $*"; exit 77; }
command -v wine >/dev/null || skip "no Wine (apt-get install wine64)"
command -v script >/dev/null || skip "no script(1) (util-linux)"
[ -f "$win_dir/vnet/release/q2ded.exe" ] || skip "no Windows build in $win_dir (scripts/build-windows.sh --both)"
[ -f "$q2_data/baseq2/pak0.pak" ] || { echo "no $q2_data/baseq2/pak0.pak (scripts/fetch-test-data.sh)" >&2; exit 2; }
if [ ! -x "$relay_bin" ] && [ "$relay_bin" = "$root/build/relay/vnet-relay" ]; then
	"$root/scripts/build-relay.sh" >&2 || exit 2
fi
[ -x "$relay_bin" ] || { echo "no relay at $relay_bin (scripts/build-relay.sh)" >&2; exit 2; }
t_build_probe
if t_udp_listening 27910; then
	echo "UDP port 27910 is in use: these cases need q2ded's default port" >&2
	exit 2
fi
# Wine 9's wineserver aborts ("free(): invalid pointer") when /run/user/UID is missing and it
# falls back to /tmp (containers without a login session); the directory is what it expects.
if [ ! -d "/run/user/$(id -u)" ]; then
	if [ "$(id -u)" = 0 ]; then
		t_note "creating /run/user/0 (Wine's wineserver needs it)"
		mkdir -p -m 700 "/run/user/0"
	else
		skip "/run/user/$(id -u) is missing: Wine's wineserver needs it"
	fi
fi

export WINEPREFIX="$t_tmp/wine" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml="
# wine_stop: end this prefix's wineserver (and so every Windows process of it), and remove the
# directory of its socket (/run/user/UID/wine/server-DEV-INODE of the prefix), which Wine keeps
wine_stop() {
	[ -d "$WINEPREFIX" ] || return 0
	local sdir
	sdir="/run/user/$(id -u)/wine/$(stat -c 'server-%d-%i' "$WINEPREFIX" | awk -F- '{printf "server-%x-%x", $2, $3}')"
	wineserver -k 2>/dev/null; wineserver -w 2>/dev/null
	rm -rf "$sdir"
	true
}
trap 'wine_stop; t_cleanup' EXIT
t_note "a Wine prefix ($(wine --version 2>/dev/null))"
if ! wineboot -i > "$t_tmp/wineboot.txt" 2>&1; then
	cat "$t_tmp/wineboot.txt" >&2; echo "wineboot failed" >&2; exit 2
fi
data_win="$(winepath -w "$q2_data")"

# win_q2ded NAME VARIANT ARGS...: q2ded.exe of WIN_DIR/VARIANT under Wine, on a pseudo terminal;
# sets srv_pid and srv_log (its qconsole.log); its exit status goes to $t_tmp/NAME.status
win_q2ded() {
	local name="$1" variant="$2"; shift 2
	local cmd a
	cmd="wine $(printf '%q' "$win_dir/$variant/release/q2ded.exe") -datadir $(printf '%q' "$data_win") +set logfile 2"
	for a in "$@"; do cmd="$cmd $(printf '%q' "$a")"; done
	rm -f "$t_tmp/$name.status"
	find "$WINEPREFIX/drive_c/users" -name qconsole.log -delete 2>/dev/null
	( script -qfec "$cmd" "$t_tmp/$name.pty.txt" < /dev/null > /dev/null 2>&1; echo $? > "$t_tmp/$name.status" ) &
	srv_pid=$!
	t_pids+=("$srv_pid")
	srv_log=""
	local i
	for i in $(seq 1 300); do
		srv_log="$(find "$WINEPREFIX/drive_c/users" -path '*/YamagiQ2/*/qconsole.log' 2>/dev/null | head -1)"
		[ -n "$srv_log" ] && return 0
		[ -f "$t_tmp/$name.status" ] && break
		sleep 0.1
	done
	srv_log="$t_tmp/$name.nolog"; : > "$srv_log"
}

# win_stop: stop q2ded.exe without asking it (a case that failed): Wine ends every Windows process
# of the prefix, then script(1) and the subshell around it end
win_stop() {
	wineserver -k 2>/dev/null
	t_wait_pid "$srv_pid" 10 || t_stop_pid "$srv_pid"
}

# win_quit NAME PROBEARGS...: "rcon quit" with q2probe, then q2ded.exe must end with status 0
win_quit() {
	local name="$1"; shift
	t_probe "$name-quit" --timeout 5 --rcon quit "$@"
	t_wait_pid "$srv_pid" 20 || win_stop
	t_check "$name: \"rcon quit\" ended q2ded.exe, status $(cat "$t_tmp/$name.status" 2>/dev/null || echo none)" \
		test "$(cat "$t_tmp/$name.status" 2>/dev/null)" = 0
}

server_args=(+set maxclients 4 +set deathmatch 1 +set rcon_password x +map demo1)

plain_case() {	# plain_case NAME VARIANT [ARGS...]
	local name="$1" variant="$2"; shift 2
	t_note "$name: q2ded.exe ($variant) on UDP"
	win_q2ded "$name" "$variant" "$@" "${server_args[@]}"
	t_wait_for "$srv_log" '^[0-9]+ teams with' 30
	t_check "$name: q2ded.exe loaded demo1" srv_has '^------- server initialization'
	t_probe "$name-probe" --timeout 20 --connect --load udp:127.0.0.1:27910
	local po="$probe_out"
	t_check "$name: challenge over UDP" has "$po" '^probe: challenge [0-9]+$'
	t_check "$name: client_connect" has "$po" '^probe: client_connect$'
	t_check "$name: the probe loaded the level and got a frame" \
		has "$po" '^probe: load: in the game \([0-9]+ configstrings, [0-9]+ baselines\)$'
	t_check "$name: the server saw the player enter" srv_has '^q2probe entered the game$'
	win_quit "$name" udp:127.0.0.1:27910
}

room_case() {
	local name=room code
	t_note "$name: q2ded.exe (vnet) hosts a relay room"
	t_start_relay
	local R="127.0.0.1:$relay_port"
	win_q2ded "$name" vnet +set net_relay_udp "$R" "${server_args[@]}"
	local i
	for i in $(seq 1 300); do
		code="$(tr -d '\r' < "$srv_log" | sed -n 's/^Room code: \([A-Z2-9]\{6\}\)$/\1/p' | head -1)"
		[ -n "$code" ] && break
		sleep 0.1
	done
	if [ -z "$code" ]; then
		t_bad "$name: q2ded.exe printed \"Room code: XXXXXX\" within 30 s"; tail -5 "$srv_log"
		win_stop; t_stop_pid "$relay_pid"; return
	fi
	t_ok "$name: q2ded.exe printed \"Room code: $code\""
	t_probe "$name-probe" --relay "$R" --timeout 20 --connect --load --long 1300 "room:$code"
	local po="$probe_out" st=$t_status long
	t_check "$name: the probe joined the room by its code" has "$po" "^Joined room $code as 10\.0\.0\.[0-9]+\.$"
	t_check "$name: challenge" has "$po" '^probe: challenge [0-9]+$'
	t_check "$name: client_connect" has "$po" '^probe: client_connect$'
	t_check "$name: the probe loaded the level and got a frame" \
		has "$po" '^probe: load: in the game \([0-9]+ configstrings, [0-9]+ baselines\)$'
	long="$(sed -n 's/^probe: long sent: //p' "$po")"
	t_check "$name: q2ded.exe logged the whole 1304-byte rcon packet (two fragments put together)" \
		bash -c '[ -n "$1" ] && tr -d "\r" < "$2" | grep -qaxF -- "$1"' _ "$long" "$srv_log"
	t_check "$name: the server saw the player enter" srv_has '^q2probe entered the game$'
	t_check "$name: the long echo came back" has "$po" '^probe: long echo answered'
	t_check "$name: nothing failed in the probe, status $st" bash -c '! grep -qa "FAIL" "$1" && [ "$2" = 0 ]' _ "$po" "$st"
	win_quit "$name" --relay "$R" "room:$code"
	t_stop_pid "$relay_pid"
}

unit_case() {
	local cc="${MINGW_CHOST:-x86_64-w64-mingw32}-gcc" out="$t_tmp/unit" vnet="$root/ext/vnet" t seed
	if ! command -v "$cc" >/dev/null; then t_note "unit: skipped, no $cc (MinGW-w64)"; return; fi
	t_note "unit: the C unit tests, built with $cc, under Wine"
	mkdir -p "$out"
	local flags=(-std=c11 -Wall -Wextra -Werror -g -O1)
	t_check "unit: test_net_frag.exe builds" "$cc" "${flags[@]}" -I"$root/src/backends/generic/header" \
		"$root/tests/net/test_net_frag.c" "$root/src/backends/generic/net_frag.c" -o "$out/test_net_frag.exe"
	t_check "unit: test_sha256.exe builds" "$cc" "${flags[@]}" -I"$root/src/common" \
		"$root/tests/net/test_sha256.c" "$root/src/common/sha256.c" -o "$out/test_sha256.exe"
	t_check "unit: test_md5.exe builds" "$cc" "${flags[@]}" -I"$root/src/common" \
		"$root/tests/net/test_md5.c" "$root/src/common/md5.c" -o "$out/test_md5.exe"
	t_check "unit: test_frag_vnet_loopback.exe builds (vnet with its Windows flags)" "$cc" "${flags[@]}" \
		-D_WIN32_WINNT=0x0601 -DWIN32_LEAN_AND_MEAN -I"$vnet/include" -I"$vnet/src" \
		-I"$root/src/backends/generic/header" "$root/tests/net/test_frag_vnet_loopback.c" \
		"$root/src/backends/generic/net_frag.c" "$vnet"/src/*.c -lws2_32 -o "$out/test_frag_vnet_loopback.exe"
	for t in test_net_frag test_sha256 test_md5; do
		[ -f "$out/$t.exe" ] || continue
		t_check "unit: $t.exe passes under Wine" bash -c 'wine "$1" > "$2" 2>&1' _ "$out/$t.exe" "$out/$t.txt"
	done
	if [ -f "$out/test_frag_vnet_loopback.exe" ]; then
		for seed in 1 2 3 4; do
			t_check "unit: test_frag_vnet_loopback.exe $seed passes under Wine" \
				bash -c 'wine "$1" "$2" > "$3" 2>&1' _ "$out/test_frag_vnet_loopback.exe" "$seed" "$out/loopback-$seed.txt"
		done
	fi
}

client_case() {
	local code sd
	if [ ! -x "$q2ded_bin" ] || ! command -v xvfb-run >/dev/null; then
		t_note "client: skipped, it needs $q2ded_bin (scripts/build-native.sh) and xvfb-run"; return
	fi
	t_note "client: yquake2.exe (vnet) under Xvfb joins a room of the Linux q2ded"
	# the wineserver of the earlier cases has no display (its desktop process started without
	# one): yquake2.exe must start a new one under xvfb-run's DISPLAY, or it cannot open a window
	wineserver -k 2>/dev/null; wineserver -w 2>/dev/null
	t_start_relay
	local R="127.0.0.1:$relay_port"
	t_q2ded client-srv +set net_relay_udp "$R" "${server_args[@]}"
	sd="$srv_dir"
	if ! code="$(t_room_code "$sd/out.txt" 20)"; then
		t_bad "client: the Linux q2ded printed a room code"; t_stop_pid "$srv_pid"; t_stop_pid "$relay_pid"; return
	fi
	( exec xvfb-run -a -s '-screen 0 1024x768x24' wine "$win_dir/vnet/release/yquake2.exe" -datadir "$data_win" \
		+set vid_renderer soft +set vid_fullscreen 0 +set s_initsound 0 +set net_relay_udp "$R" \
		+connect "room:$code" ) > "$t_tmp/client.txt" 2>&1 &
	local cl_pid=$!
	t_pids+=("$cl_pid")
	t_check "client: yquake2.exe joined room $code and entered the game (the server says so)" \
		t_wait_for "$sd/out.txt" ' entered the game$' 45
	wineserver -k 2>/dev/null
	t_wait_pid "$cl_pid" 15 || t_stop_pid "$cl_pid"
	t_stop_pid "$srv_pid"
	t_stop_pid "$relay_pid"
}

addons_case() {
	local g n=0
	for g in ctf xatrix rogue; do
		[ -f "$win_dir/vnet/release/$g/game.dll" ] || continue
		n=$((n + 1))
		t_note "addons: q2ded.exe with $g/game.dll"
		win_q2ded "addon-$g" vnet +set game "$g" "${server_args[@]}"
		t_wait_for "$srv_log" '^[0-9]+ teams with' 30
		t_check "addons: $g: its game.dll started (\"Game is $g built on ...\")" srv_has "^Game is $g built on "
		t_check "addons: $g: its game.dll spawned demo1" srv_has '^[0-9]+ teams with'
		win_quit "addon-$g" udp:127.0.0.1:27910
	done
	[ "$n" -gt 0 ] || t_note "addons: skipped, none built (scripts/build-windows.sh --addons)"
}

want unit && unit_case
want plain && plain_case plain vnet
want room && room_case
want client && client_case
want addons && addons_case
if want plain-novnet; then
	if [ -f "$win_dir/novnet/release/q2ded.exe" ]; then
		plain_case plain-novnet novnet +set net_relay_udp 127.0.0.1:9
		t_check "plain-novnet: no room was made" bash -c '! grep -qa "Room code" "$1"' _ "$srv_log"
	else
		t_note "plain-novnet: skipped, no $win_dir/novnet (scripts/build-windows.sh --both)"
	fi
fi
wine_stop
t_result
