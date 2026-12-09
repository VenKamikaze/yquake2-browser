#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Shared helpers for the vnet relay tests (source this file).
# Adapted from doomlegacy-browser tests/net/lib.sh.
#
#   * the relay is built by scripts/build-relay.sh (once) and started on a
#     port the relay chooses itself (-udp 127.0.0.1:0, read from its LISTEN
#     line), so no fixed relay port is ever used;
#   * q2probe (tests/net/q2probe.c: a tiny Quake II client on the engine's
#     vnet driver) is built into build/net/ when its sources changed;
#   * q2ded runs as nobody (Quake II refuses root), with setpriv as
#     scripts/run-headless.sh does, in a home of its own under the test's
#     directory, on the demo data of scripts/fetch-test-data.sh;
#   * every process a test starts is recorded and stopped on exit, however
#     the test ends; t_result fails the test if any had to be killed, or if
#     anything is still running in the test's directory.
#
# A test sets nothing before sourcing; it uses $root, $t_tmp and the t_*
# functions, and ends with t_result.

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
t_pids=()
t_tmp="$(mktemp -d "${TMPDIR:-/tmp}/yq2-relay-test.XXXXXX")" || exit 2
chmod 755 "$t_tmp"	# q2ded runs as nobody and keeps its home in here
t_fail=0
t_stopped=""
t_orphans=0
relay_bin="${RELAY_BIN:-$root/build/relay/vnet-relay}"
probe_bin="${PROBE_BIN:-$root/build/net/q2probe}"	# PROBE_BIN: a probe built elsewhere (not rebuilt)
q2ded_bin="${Q2DED_BIN:-$root/release/q2ded}"
q2_data="${Q2_DATA:-$root/testdata}"

t_descendants() {	# PID: PID and everything below it
	local c
	echo "$1"
	for c in $(pgrep -P "$1" 2>/dev/null); do t_descendants "$c"; done
}

# Stop everything this test started: TERM to the recorded processes, wait up
# to 8 s, then KILL what is still alive and count it in t_orphans (t_result
# fails the test for it).
t_stop_all() {
	[ -n "$t_stopped" ] && return
	t_stopped=1
	local p i alive all=() d
	for p in "${t_pids[@]:-}"; do
		[ -n "$p" ] && all+=($(t_descendants "$p"))
	done
	for p in "${all[@]:-}"; do
		[ -n "$p" ] && kill -CONT "$p" 2>/dev/null
		[ -n "$p" ] && kill -TERM "$p" 2>/dev/null
	done
	for i in $(seq 1 80); do
		alive=0
		for p in "${all[@]:-}"; do
			[ -n "$p" ] && kill -0 "$p" 2>/dev/null && alive=1
		done
		[ "$alive" = 0 ] && break
		sleep 0.1
	done
	for p in "${all[@]:-}"; do
		if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then
			echo "orphan: process $p ($(tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | cut -c1-80)) outlived its test" >&2
			t_orphans=$((t_orphans + 1))
			kill -KILL "$p" 2>/dev/null
		fi
	done
	# anything running in one of our work directories that we never saw
	for d in /proc/[0-9]*; do
		p="${d#/proc/}"
		case "$(readlink "$d/cwd" 2>/dev/null)" in
			"$t_tmp"/*|"$t_tmp")
				echo "orphan: process $p ($(tr '\0' ' ' < "$d/cmdline" 2>/dev/null | cut -c1-80)) runs in the test directory" >&2
				t_orphans=$((t_orphans + 1)); kill -KILL "$p" 2>/dev/null ;;
		esac
	done
}

t_cleanup() {
	t_stop_all
	if [ -z "${T_KEEP:-}" ]; then rm -rf "${t_tmp:?}"; else echo "kept: $t_tmp" >&2; fi
}
trap t_cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

t_note() { echo "== $*"; }
t_ok()   { echo "  ok   $*"; }
t_bad()  { echo "  FAIL $*"; t_fail=$((t_fail + 1)); }

# t_check DESCRIPTION COMMAND...: ok if the command succeeds
t_check() {
	local what="$1"; shift
	if "$@"; then t_ok "$what"; else t_bad "$what"; fi
}

# t_needs: the server binary, the data and the relay (exit 2 if missing)
t_needs() {
	[ -x "$q2ded_bin" ] || { echo "no server at $q2ded_bin (scripts/build-native.sh)" >&2; exit 2; }
	[ -f "$q2_data/baseq2/pak0.pak" ] || { echo "no $q2_data/baseq2/pak0.pak (scripts/fetch-test-data.sh)" >&2; exit 2; }
	if [ ! -x "$relay_bin" ] && [ "$relay_bin" = "$root/build/relay/vnet-relay" ]; then
		"$root/scripts/build-relay.sh" >&2 || exit 2
	fi
	[ -x "$relay_bin" ] || { echo "no relay at $relay_bin (scripts/build-relay.sh)" >&2; exit 2; }
	t_build_probe
}

# t_build_probe: build/net/q2probe from tests/net/q2probe.c, the engine's
# driver (net_vnet.c, net_frag.c) and vnet, when one of them is newer
t_build_probe() {
	local srcs=("$root/tests/net/q2probe.c" "$root/src/backends/generic/net_vnet.c"
		"$root/src/backends/generic/net_frag.c" "$root/src/backends/generic/header/net_vnet.h"
		"$root/src/backends/generic/header/net_frag.h" "$root/src/common/header/common.h"
		"$root"/ext/vnet/src/*.c "$root/ext/vnet/include/vnet.h") s rebuild=0 vnet_objs=() f
	[ -n "${PROBE_BIN:-}" ] && return 0
	[ -f "$root/ext/vnet/include/vnet.h" ] || { echo "ext/vnet is not checked out: git submodule update --init" >&2; exit 2; }
	[ -x "$probe_bin" ] || rebuild=1
	for s in "${srcs[@]}"; do [ "$s" -nt "$probe_bin" ] && rebuild=1; done
	[ "$rebuild" = 0 ] && return 0
	local out="$root/build/net"
	mkdir -p "$out/vnet"
	# vnet with its own flags, as the Makefile builds it
	for f in "$root"/ext/vnet/src/*.c; do
		${CC:-cc} -std=c11 -D_POSIX_C_SOURCE=200809L -O2 -g -I"$root/ext/vnet/include" -I"$root/ext/vnet/src" \
			-c "$f" -o "$out/vnet/$(basename "${f%.c}").o" || exit 2
		vnet_objs+=("$out/vnet/$(basename "${f%.c}").o")
	done
	${CC:-cc} -std=gnu11 -Wall -O2 -g -DUSE_VNET -DYQ2OSTYPE='"Linux"' -DYQ2ARCH='"probe"' \
		-I"$root/ext/vnet/include" "$root/tests/net/q2probe.c" \
		"$root/src/backends/generic/net_vnet.c" "$root/src/backends/generic/net_frag.c" \
		"${vnet_objs[@]}" -o "$probe_bin" || { echo "q2probe did not build" >&2; exit 2; }
}

# t_start_relay [relay flags...]: sets relay_pid and relay_port; its log is
# $relay_log. T_RELAY_PORT=N binds that port instead of one the relay picks
# (to bring a relay back on the same address).
t_start_relay() {
	local log="$t_tmp/relay-$$-$RANDOM.log" i
	"$relay_bin" -udp "127.0.0.1:${T_RELAY_PORT:-0}" -http "" -v "$@" > "$log" 2>&1 &
	relay_pid=$!
	t_pids+=("$relay_pid")
	relay_log="$log"
	for i in $(seq 1 50); do
		if grep -q '^LISTEN' "$log" 2>/dev/null; then
			relay_port="$(sed -n 's/^LISTEN udp=[^ ]*:\([0-9][0-9]*\) .*/\1/p' "$log" | head -1)"
			[ -n "$relay_port" ] && return 0
		fi
		kill -0 "$relay_pid" 2>/dev/null || break
		sleep 0.1
	done
	echo "the relay did not start:" >&2; cat "$log" >&2
	exit 2
}

# t_stop_pid PID: stop one recorded process now (TERM, then KILL after 5 s)
t_stop_pid() {
	local pid="$1" i p all
	all=($(t_descendants "$pid"))
	for p in "${all[@]}"; do kill -CONT "$p" 2>/dev/null; kill -TERM "$p" 2>/dev/null; done
	for i in $(seq 1 50); do
		kill -0 "$pid" 2>/dev/null || break
		sleep 0.1
	done
	if kill -0 "$pid" 2>/dev/null; then
		for p in "${all[@]}"; do kill -KILL "$p" 2>/dev/null; done
		echo "orphan: process $pid had to be killed" >&2
		t_orphans=$((t_orphans + 1))
	fi
	wait "$pid" 2>/dev/null
}

# t_wait_for FILE REGEX SECONDS [COUNT]: 0 when REGEX appears in FILE (COUNT
# times, default 1)
t_wait_for() {
	local f="$1" re="$2" secs="$3" count="${4:-1}" i
	for i in $(seq 1 $((secs * 10))); do
		[ "$(grep -Ec -- "$re" "$f" 2>/dev/null)" -ge "$count" ] && return 0
		sleep 0.1
	done
	return 1
}

# t_wait_pid PID SECONDS: wait for a child of this shell to end. Sets t_status
# to its exit status, or 999 if it did not end in time (it is then killed).
t_wait_pid() {
	local pid="$1" secs="$2" i
	for i in $(seq 1 $((secs * 10))); do
		if ! kill -0 "$pid" 2>/dev/null; then
			wait "$pid" 2>/dev/null; t_status=$?
			return 0
		fi
		sleep 0.1
	done
	kill -TERM "$pid" 2>/dev/null; sleep 0.5; kill -KILL "$pid" 2>/dev/null
	wait "$pid" 2>/dev/null
	t_status=999
	return 1
}

# t_free_port: a UDP port nobody listens on (for q2ded's "port")
t_free_port() {
	local p hex
	while :; do
		p=$((28000 + RANDOM % 4000))
		hex="$(printf '%04X' "$p")"
		grep -q ":$hex " /proc/net/udp /proc/net/udp6 2>/dev/null || { echo "$p"; return; }
	done
}

# t_udp_listening PORT: something listens on UDP PORT
t_udp_listening() {
	grep -q ":$(printf '%04X' "$1") " /proc/net/udp /proc/net/udp6 2>/dev/null
}

# t_q2ded NAME ARGS...: start q2ded (as nobody when root) with HOME
# $t_tmp/NAME, output in $t_tmp/NAME/out.txt, with $T_ENV (VAR=value words)
# in its environment. Sets srv_pid and srv_dir.
t_q2ded() {
	local name="$1"; shift
	local run=() group
	srv_dir="$t_tmp/$name"
	mkdir -p "$srv_dir/.local/share"
	if [ "$(id -u)" = 0 ]; then
		group="$(id -gn nobody)"	# nogroup on Debian, nobody on Arch
		chown -R "nobody:$group" "$srv_dir"
		run=(setpriv --reuid=nobody --regid="$group" --clear-groups)
	fi
	# a server that floods its output must not fill the disk: 256 MB; its
	# stdout is line-buffered (stdbuf) so the log can be read as it runs.
	# stdin is a FIFO opened read-write: it never ends and never has data.
	# (q2ded's NET_Sleep select()s on stdin; on /dev/null, always
	# readable, it would never sleep and the game clock would run slow.)
	mkfifo "$srv_dir/stdin"
	( ulimit -f 262144; cd "$srv_dir" && exec env HOME="$srv_dir" ${T_ENV:-} stdbuf -oL "${run[@]}" \
		"$q2ded_bin" -datadir "$q2_data" "$@" <> "$srv_dir/stdin" > "$srv_dir/out.txt" 2>&1 ) &
	srv_pid=$!
	t_pids+=("$srv_pid")
}

# t_room_code FILE SECONDS [NTH]: prints the NTH (default 1) room code the
# server in FILE announced ("Room code: XXXXXX"); status 1 if none in time
t_room_code() {
	local f="$1" secs="$2" nth="${3:-1}"
	t_wait_for "$f" '^Room code: [A-Z2-9]{6}$' "$secs" "$nth" || return 1
	sed -n 's/^Room code: \([A-Z2-9]\{6\}\)$/\1/p' "$f" | sed -n "${nth}p"
}

# t_probe NAME ARGS...: run q2probe in the foreground, output in
# $t_tmp/NAME.txt (and on stdout with --show). Sets t_status.
t_probe() {
	local name="$1"; shift
	( cd "$t_tmp" && exec env ${T_ENV:-} "$probe_bin" "$@" ) > "$t_tmp/$name.txt" 2>&1
	t_status=$?
	probe_out="$t_tmp/$name.txt"
}

# t_probe_bg NAME ARGS...: q2probe in the background; sets probe_pid and probe_out
t_probe_bg() {
	local name="$1"; shift
	probe_out="$t_tmp/$name.txt"
	( cd "$t_tmp" && exec env ${T_ENV:-} "$probe_bin" "$@" ) > "$probe_out" 2>&1 &
	probe_pid=$!
	t_pids+=("$probe_pid")
}

t_result() {
	t_stop_all
	t_check "no process this test started had to be killed or is left running" test "$t_orphans" -eq 0
	if [ "$t_fail" -eq 0 ]; then echo "PASS"; exit 0; fi
	echo "FAILED: $t_fail check(s)"; exit 1
}
