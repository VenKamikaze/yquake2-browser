#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Quake II through a local vnet relay (PLAN.md C4, acceptance 1, 2, 3, 5, 6).
#
#   tests/net/test-relay.sh                  # every case
#   tests/net/test-relay.sh --only REGEX     # the cases whose name matches
#   tests/net/test-relay.sh --list           # the case names
#   tests/net/test-relay.sh --impair SPEC    # the impairment of the impaired case
#   tests/net/test-relay.sh --keep           # keep the logs (printed at the end)
#
# Cases (each starts its own relay, on a port the relay picks, and q2ded as
# nobody on the demo data; q2ded uses its default port 27910, which must be
# free):
#   no-relay   q2ded +map demo1 without net_relay_udp: listens on UDP 27910 as
#              before, answers getchallenge and rcon there, and its driver
#              made no vnet context (net_status: no relay, both rooms off)
#   room       q2ded with net_relay_udp hosts a room; q2probe (a tiny Quake II
#              client on the engine's own vnet driver) joins it by the code
#              the server printed and gets challenge, client_connect, an rcon
#              echo of a 1304-byte packet (the server logs the whole command:
#              it reassembled two fragments) and the complete "rcon cvarlist"
#              (several print packets of up to 1394 bytes, each sent as two
#              fragments; every line well formed, as many as "N cvars" says);
#              the server's net_status counts assembled packets; and a plain
#              UDP getchallenge to 127.0.0.1:27910 is still answered (mixed)
#   impaired   the same with VNET_IMPAIR on the server and on the probe (a seed
#              each; default lat=30,jit=10,loss=3,dup=2,reorder=3): challenge
#              and connect succeed, the long packet arrives whole, nothing that
#              arrives is corrupted (lost replies are allowed), and vnet says
#              it took the impairment in both processes
#   client     the native client (release/quake2, SDL 2 or 3, under xvfb-run)
#              joins the room with "connect room:CODE" and enters the game;
#              then a second client is refused by a code that is no room and
#              stops connecting. Skipped (said so) without release/quake2 or
#              xvfb-run.
# Exit status: 0 pass, 1 fail, 2 bad set-up.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

only=""
list=0
impair="lat=30,jit=10,loss=3,dup=2,reorder=3"
while [ $# -gt 0 ]; do
	case "$1" in
		--only) only="${2:?}"; shift 2 ;;
		--list) list=1; shift ;;
		--impair) impair="${2:?}"; shift 2 ;;
		--keep) T_KEEP=1; shift ;;
		-h|--help) sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
	esac
done
cases="no-relay room impaired client"
if [ "$list" = 1 ]; then echo $cases | tr ' ' '\n'; exit 0; fi
want() { [ -z "$only" ] || [[ "$1" =~ $only ]]; }
has() { grep -qaE -- "$2" "$1" 2>/dev/null; }	# has FILE REGEX

t_needs
if t_udp_listening 27910; then
	echo "UDP port 27910 is in use: these cases need q2ded's default port" >&2
	exit 2
fi

# 40 more cvars on the server, so that "cvarlist" is several full print
# packets: a config in the server's home (the command line takes 50 words)
server_args=(+set maxclients 4 +set deathmatch 1 +set rcon_password x +exec q2probe_pad.cfg +map demo1)
pad_cfg() {	# pad_cfg NAME: the config, in the home t_q2ded NAME will use
	local d="$t_tmp/$1/.yq2/baseq2" i
	mkdir -p "$d"
	for i in $(seq 1 40); do
		echo "set q2probe_pad_$i padding-value-$i-abcdefghijklmnopqrstuvwxyz-0123456789-ABCDEFGHIJKLMNOPQRSTUVWXYZ"
	done > "$d/q2probe_pad.cfg"
}

# stop the server of a case (and check it was still running)
stop_server() {
	t_check "$1: the server ran until the end" kill -0 "$srv_pid"
	t_stop_pid "$srv_pid"
}

# ---------------------------------------------------------------------------

no_relay_case() {
	t_note "no-relay: q2ded without a relay, as before"
	pad_cfg nr
	t_q2ded nr "${server_args[@]}"
	local sd="$srv_dir"
	t_probe nr-udp --timeout 20 --rcon net_status udp:127.0.0.1:27910
	t_check "a plain UDP getchallenge to 127.0.0.1:27910 is answered" has "$probe_out" '^probe: challenge [0-9]+'
	t_check "q2ded listens on UDP 27910" t_udp_listening 27910
	t_check "rcon over UDP: no relay configured" has "$probe_out" '^relay: none configured'
	t_check "rcon over UDP: the driver made no vnet context (host room off)" has "$probe_out" '^host room: off$'
	t_check "rcon over UDP: no joined room either" has "$probe_out" '^joined room: off$'
	t_check "the server said nothing about rooms or vnet" bash -c '! grep -qaE "Room code|room|vnet" "$1"' _ "$sd/out.txt"
	stop_server no-relay
}

# room_run NAME STRICT: a server with a relay and the probe; STRICT=1 checks
# that nothing was lost
room_run() {
	local name="$1" strict="$2" sd code tries st long
	t_start_relay
	local R="127.0.0.1:$relay_port"
	local t0=$SECONDS
	pad_cfg "$name-srv"
	T_ENV="${SRV_ENV:-}" t_q2ded "$name-srv" +set net_relay_udp "$R" "${server_args[@]}"
	sd="$srv_dir"
	if ! code="$(t_room_code "$sd/out.txt" 20)"; then
		t_bad "$name: the server printed \"Room code: XXXXXX\" within 20 s"; tail -5 "$sd/out.txt"
		stop_server "$name"; t_stop_pid "$relay_pid"; return
	fi
	t_ok "$name: the server printed \"Room code: $code\" ($((SECONDS - t0)) s)"
	t_check "$name: the server says how players join" \
		has "$sd/out.txt" "^Players join with \"connect room:$code\""

	# A lost client_connect is never sent again (Quake II's server rejects a
	# repeated connect from the same address as "too soon"): under loss the
	# probe may need a second try, from a new context and address.
	local args=(--relay "$R" --timeout 15 --connect --long 1300 --rcon cvarlist --check-cvarlist)
	[ "$strict" = 1 ] && args+=(--strict)
	for tries in 1 2 3; do
		T_ENV="${PROBE_ENV:+${PROBE_ENV}$tries}" t_probe "$name-probe-$tries" "${args[@]}" "room:$code"
		st=$t_status
		[ "$st" = 4 ] && [ "$strict" = 0 ] && has "$probe_out" '^probe: challenge' && continue
		break
	done
	local po="$probe_out"
	t_check "$name: the probe joined the room by its code" has "$po" "^Joined room $code as 10\.0\.0\.[0-9]+\.$"
	t_check "$name: challenge" has "$po" '^probe: challenge [0-9]+$'
	t_check "$name: client_connect (try $tries)" has "$po" '^probe: client_connect$'
	t_check "$name: the server saw the player connect" has "$sd/out.txt" '^q2probe connected'
	long="$(sed -n 's/^probe: long sent: //p' "$po")"
	t_check "$name: the server logged the whole 1304-byte rcon packet (two fragments put together)" \
		grep -qaxF -- "$long" "$sd/out.txt"
	t_check "$name: the long echo came back" has "$po" '^probe: long echo answered'
	local frag
	frag="$(sed -n 's/^probe: rcon output: [0-9]* packets, [0-9]* bytes, \([0-9]*\) fragmented$/\1/p' "$po")"
	if [ "$strict" = 1 ]; then
		t_check "$name: cvarlist complete, every line in order" has "$po" '^probe: cvarlist complete: [0-9]+ cvars$'
		t_check "$name: several replies came as two fragments each (${frag:-0})" test "${frag:-0}" -ge 3
	else
		t_check "$name: at least one reply came as two fragments (${frag:-0})" test "${frag:-0}" -ge 1
	fi
	t_check "$name: nothing that arrived was corrupted (no FAIL from the probe), probe status $st" \
		bash -c '! grep -qa "FAIL" "$1" && [ "$2" = 0 ]' _ "$po" "$st"

	# the server's own counters: it put fragmented packets together
	# (one rcon request, not sent again: under loss, ask up to 3 times)
	for tries in 1 2 3; do
		t_probe "$name-status-$tries" --relay "$R" --timeout 10 --rcon net_status "room:$code"
		has "$probe_out" '^  received [0-9]+ \(whole' && break
	done
	local assembled
	assembled="$(sed -n 's/^  received [0-9]* (whole [0-9]*, assembled \([0-9]*\)).*/\1/p' "$probe_out" | head -1)"
	t_check "$name: the server's net_status shows its room and packets it assembled (${assembled:-none})" \
		bash -c 'grep -qa "^host room: in the room $1 as 10.0.0.1" "$2" && [ "${3:-0}" -ge 1 ]' _ "$code" "$probe_out" "$assembled"

	if [ "$name" = room ]; then
		t_probe "$name-cvar" --relay "$R" --timeout 15 --rcon net_room "room:$code"
		t_check "$name: the read-only cvar net_room holds the code" has "$probe_out" "\"net_room\" is \"$code\""
		t_probe "$name-udp" --timeout 10 udp:127.0.0.1:27910
		t_check "$name: mixed: a plain UDP getchallenge to 127.0.0.1:27910 is still answered" \
			has "$probe_out" '^probe: challenge [0-9]+$'
	fi
	if [ -n "${SRV_ENV:-}" ]; then
		t_check "$name: vnet took the impairment from VNET_IMPAIR in the server" \
			has "$sd/out.txt" '^vnet: impairment from VNET_IMPAIR="'
		t_check "$name: and in the probe" has "$po" '^vnet: impairment from VNET_IMPAIR="'
	fi
	t_check "$name: no vnet error or room failure in the server's log" \
		bash -c '! grep -aE "^vnet: |^Room .* closed|^Can.t create" "$1" | grep -qav "^vnet: impairment from"' _ "$sd/out.txt"
	stop_server "$name"
	t_stop_pid "$relay_pid"
}

room_case() {
	t_note "room: q2ded hosts a room, q2probe joins it by code"
	SRV_ENV="" PROBE_ENV="" room_run room 1
}

impaired_case() {
	t_note "impaired: the same with VNET_IMPAIR=$impair on both"
	SRV_ENV="VNET_IMPAIR=$impair,seed=11" PROBE_ENV="VNET_IMPAIR=$impair,seed=2" room_run impaired 0
}

client_case() {
	t_note "client: the native client joins the room with connect room:CODE"
	local q2="$root/release/quake2"
	if [ ! -x "$q2" ] || ! command -v xvfb-run >/dev/null; then
		echo "  skipped: needs release/quake2 (scripts/build-native.sh with SDL) and xvfb-run"
		return
	fi
	t_start_relay
	local R="127.0.0.1:$relay_port" code
	pad_cfg cl-srv
	t_q2ded cl-srv +set net_relay_udp "$R" "${server_args[@]}"
	local sd="$srv_dir" sp="$srv_pid"
	if ! code="$(t_room_code "$sd/out.txt" 20)"; then
		t_bad "client: the server printed a room code"; stop_server client; return
	fi
	t_client cl-a +set net_relay_udp "$R" +connect "room:$code"
	local ad="$client_dir" ap="$client_pid" t0=$SECONDS
	t_wait_for "$sd/out.txt" 'entered the game' 60
	t_wait_for "$ad/out.txt" 'entered the game' 10	# the client's console lags a little
	t_check "client: joined the room ($((SECONDS - t0)) s)" has "$ad/out.txt" "^Joined room $code as 10\.0\.0\.[0-9]+\.$"
	t_check "client: the server says the player entered the game" has "$sd/out.txt" 'entered the game'
	t_check "client: its console shows the map (demo1) loaded and the player in the game" \
		bash -c 'grep -qa "Map: demo1" "$1" && grep -qa "entered the game" "$1"' _ "$ad/out.txt"

	t_client cl-b +set net_relay_udp "$R" +connect "room:ZZZZZZ"
	local bd="$client_dir" bp="$client_pid"
	t_wait_for "$bd/out.txt" "Can't join room ZZZZZZ" 20
	sleep 4
	t_check "client: a code that is no room ends the connect with a plain message" \
		has "$bd/out.txt" "^Can't join room ZZZZZZ on relay $R: no such room"
	t_check "client: and the client stops trying (no \"Connecting to\" after it)" \
		bash -c '! sed -n "/^Can.t join room ZZZZZZ/,\$p" "$1" | grep -q "Connecting to"' _ "$bd/out.txt"
	t_check "client: both clients still run" bash -c 'kill -0 "$1" && kill -0 "$2"' _ "$ap" "$bp"
	t_stop_pid "$ap"; t_stop_pid "$bp"
	stop_server client
	t_stop_pid "$relay_pid"
}

# t_client NAME ARGS...: the native client under xvfb-run, as nobody, HOME
# in $t_tmp/NAME; sets client_pid and client_dir
t_client() {
	local name="$1"; shift
	local run=() group
	client_dir="$t_tmp/$name"
	mkdir -p "$client_dir/.local/share"
	if [ "$(id -u)" = 0 ]; then
		group="$(id -gn nobody)"
		chown -R "nobody:$group" "$client_dir"
		run=(setpriv --reuid=nobody --regid="$group" --clear-groups)
	fi
	( ulimit -f 262144; cd "$client_dir" && exec env HOME="$client_dir" SDL_AUDIODRIVER=dummy \
		xvfb-run -a -s "-ac -screen 0 640x480x24" stdbuf -oL "${run[@]}" "$root/release/quake2" \
		-datadir "$q2_data" +set vid_fullscreen 0 +set r_mode 4 +set s_initsound 0 +set cl_maxfps 60 \
		+set vid_maxfps 60 "$@" < /dev/null > "$client_dir/out.txt" 2>&1 ) &
	client_pid=$!
	t_pids+=("$client_pid")
}

# ---------------------------------------------------------------------------

want no-relay && no_relay_case
want room && room_case
want impaired && impaired_case
want client && client_case
t_result
