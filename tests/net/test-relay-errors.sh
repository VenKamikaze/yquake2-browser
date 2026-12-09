#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# How Quake II's relay rooms fail (PLAN.md C4, acceptance 4): every case
# ends with its message within a time limit, and nothing retries forever.
#
#   tests/net/test-relay-errors.sh                # every case
#   tests/net/test-relay-errors.sh --only REGEX   # the cases whose name matches
#   tests/net/test-relay-errors.sh --list         # the case names
#   tests/net/test-relay-errors.sh --keep         # keep the logs
#
# Cases (q2probe is a tiny Quake II client on the engine's own vnet driver;
# it ends with status 3 when its room fails, as the client ends its connect):
#   no-relay      room:CODE with no relay configured: "no relay is configured"
#   bad-code      room:ABC23I (I is not in the alphabet): "not a room address"
#   no-room       room:ZZZZZZ on a running relay: "no such room"
#   room-full     a relay with -max-members 2: the host warns that maxclients
#                 is more than the room takes; a probe fills the room; the next
#                 one is told "room is full"
#   unreachable   a relay address nobody answers on: a joiner gives up with
#                 "relay unreachable" (or timed out); a host says it can't
#                 create a room, tries again after 5 s, then 10 s, and still
#                 answers plain UDP on 27910 meanwhile
#   relay-killed  the relay dies while a player is in the game: the player is
#                 told "Lost room", the host "Room X closed ... A new room in
#                 5 s", the server drops the player ("left: the room closed");
#                 the relay comes back on the same address and the host
#                 announces a new room code
# Exit status: 0 pass, 1 fail, 2 bad set-up.
# Option parsing, --help, --list and the want/has helpers are adapted from
# doomlegacy-browser tests/net/test-relay-errors.sh.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib.sh"

only=""
list=0
while [ $# -gt 0 ]; do
	case "$1" in
		--only) only="${2:?}"; shift 2 ;;
		--list) list=1; shift ;;
		--keep) T_KEEP=1; shift ;;
		-h|--help) sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "unknown option: $1 (see --help)" >&2; exit 2 ;;
	esac
done
cases="no-relay bad-code no-room room-full unreachable relay-killed"
if [ "$list" = 1 ]; then echo $cases | tr ' ' '\n'; exit 0; fi
want() { [ -z "$only" ] || [[ "$1" =~ $only ]]; }
has() { grep -qaE -- "$2" "$1" 2>/dev/null; }	# has FILE REGEX

t_needs
if t_udp_listening 27910; then
	echo "UDP port 27910 is in use: these cases need q2ded's default port" >&2
	exit 2
fi
server_args=(+set maxclients 4 +set deathmatch 1 +set rcon_password x +map demo1)

# probe_case NAME LIMIT REGEX ARGS...: q2probe ends with status 3 and REGEX
# within LIMIT seconds
probe_case() {
	local name="$1" limit="$2" re="$3" t0; shift 3
	t0=$SECONDS
	t_probe "$name" --timeout 30 "$@"
	local took=$((SECONDS - t0))
	t_check "$name: \"$(grep -aE -m1 -- "$re" "$probe_out" | cut -c1-110)\" (status $t_status, $took s)" \
		bash -c 'grep -qaE -- "$1" "$2" && [ "$3" = 3 ] && [ "$4" -le "$5" ]' _ "$re" "$probe_out" "$t_status" "$took" "$limit"
}

stop_server() {
	t_check "$1: the server ran until the end" kill -0 "$srv_pid"
	t_stop_pid "$srv_pid"
}

# ---------------------------------------------------------------------------

no_relay_case() {
	t_note "no-relay: a room address with no relay configured"
	probe_case no-relay 3 "^Can't reach room:K7M2QX: no relay is configured \(set net_relay_udp to the relay's host:port\)$" room:K7M2QX
}

bad_code_case() {
	t_note "bad-code: a code that can't be one"
	t_start_relay
	probe_case bad-code 3 '^room:ABC23I is not a room address: the code is 6 letters and digits' \
		--relay "127.0.0.1:$relay_port" room:ABC23I
	probe_case bad-code-short 3 '^room:ABC is not a room address' --relay "127.0.0.1:$relay_port" room:ABC
	t_stop_pid "$relay_pid"
}

no_room_case() {
	t_note "no-room: a code nobody created"
	t_start_relay
	probe_case no-room 5 "^Can't join room ZZZZZZ on relay 127\.0\.0\.1:$relay_port: no such room \(check the code\)\.$" \
		--relay "127.0.0.1:$relay_port" room:zzzzzz
	t_stop_pid "$relay_pid"
}

room_full_case() {
	t_note "room-full: a room of 2 members"
	t_start_relay -max-members 2
	local R="127.0.0.1:$relay_port" code
	t_q2ded full-srv +set net_relay_udp "$R" "${server_args[@]}"
	if ! code="$(t_room_code "$srv_dir/out.txt" 20)"; then
		t_bad "room-full: the server printed a room code"; stop_server room-full; t_stop_pid "$relay_pid"; return
	fi
	t_check "room-full: the host warns maxclients is more than the room takes" \
		has "$srv_dir/out.txt" '^Warning: maxclients allows 4 players from outside, the room only 1 besides the host\.$'
	t_probe_bg full-member --relay "$R" --timeout 10 --join-only --hold 15000 "room:$code"
	local member=$probe_pid mo="$probe_out"
	t_wait_for "$mo" '^Joined room' 10
	t_check "room-full: the first player joined" has "$mo" "^Joined room $code as 10\.0\.0\.2\.$"
	probe_case room-full 5 "^Can't join room $code on relay $R: room is full\.$" --relay "$R" "room:$code"
	t_stop_pid "$member"
	stop_server room-full
	t_stop_pid "$relay_pid"
}

unreachable_case() {
	t_note "unreachable: nothing answers at the relay address"
	# a port a relay had a moment ago: nobody listens on it now
	t_start_relay
	local R="127.0.0.1:$relay_port"
	t_stop_pid "$relay_pid"
	probe_case unreachable-join 15 "^Can't join room K7M2QX on relay $R: (relay unreachable|timed out)" \
		--relay "$R" room:K7M2QX

	local t0=$SECONDS
	t_q2ded unr-srv +set net_relay_udp "$R" "${server_args[@]}"
	local so="$srv_dir/out.txt"
	t_wait_for "$so" "^Can't create a room on relay $R: .*\. A new room in 5 s\.$" 15
	t_check "unreachable: the host can't create a room, and says when it tries again ($((SECONDS - t0)) s)" \
		has "$so" "^Can't create a room on relay $R: (relay unreachable|timed out).*\. A new room in 5 s\.$"
	t_wait_for "$so" '\. A new room in 10 s\.$' 25
	t_check "unreachable: the next try comes later (10 s), not in a loop ($((SECONDS - t0)) s)" \
		has "$so" '\. A new room in 10 s\.$'
	t_check "unreachable: no more than these two tries so far" \
		test "$(grep -ac "^Can't create a room" "$so")" -le 2
	t_probe unr-udp --timeout 10 udp:127.0.0.1:27910
	t_check "unreachable: the host still answers plain UDP on 27910" has "$probe_out" '^probe: challenge [0-9]+$'
	stop_server unreachable
}

relay_killed_case() {
	t_note "relay-killed: the relay dies in the middle of a game"
	t_start_relay -keepalive 1s
	local R="127.0.0.1:$relay_port" port="$relay_port" code
	t_q2ded kill-srv +set net_relay_udp "$R" "${server_args[@]}"
	local so="$srv_dir/out.txt"
	if ! code="$(t_room_code "$so" 20)"; then
		t_bad "relay-killed: the server printed a room code"; stop_server relay-killed; t_stop_pid "$relay_pid"; return
	fi
	t_probe_bg kill-player --relay "$R" --timeout 20 --connect --hold 60000 "room:$code"
	local player=$probe_pid po="$probe_out"
	t_wait_for "$po" '^probe: client_connect$' 20
	t_check "relay-killed: a player is in the game" has "$po" '^probe: client_connect$'

	local t0=$SECONDS
	t_stop_pid "$relay_pid"
	t_wait_pid "$player" 20
	local took=$((SECONDS - t0))
	t_check "relay-killed: the player is told \"$(grep -a -m1 '^Lost room' "$po")\" and stops (status $t_status, $took s)" \
		bash -c 'grep -qaE "^Lost room $1: " "$2" && [ "$3" = 3 ]' _ "$code" "$po" "$t_status"
	t_wait_for "$so" "^Room $code closed: " 20
	t_check "relay-killed: the host says \"$(grep -a -m1 "^Room $code closed" "$so")\" ($((SECONDS - t0)) s)" \
		has "$so" "^Room $code closed: .*\. A new room in 5 s\.$"
	t_wait_for "$so" '^q2probe left: the room closed$' 10
	t_check "relay-killed: the server dropped the player of the closed room" \
		has "$so" '^q2probe left: the room closed$'

	# the relay comes back on the same address: the host's next try makes a
	# new room (5 or 10 s after the last failure)
	T_RELAY_PORT="$port" t_start_relay -keepalive 1s
	local t1=$SECONDS code2
	if code2="$(t_room_code "$so" 30 2)"; then
		t_ok "relay-killed: the host announced a new room, $code2, $((SECONDS - t1)) s after the relay came back"
	else
		t_bad "relay-killed: the host announced a new room within 30 s of the relay coming back"
	fi
	t_probe kill-again --relay "$R" --timeout 15 "room:${code2:-K7M2QX}"
	t_check "relay-killed: and players can join it" has "$probe_out" '^probe: challenge [0-9]+$'
	stop_server relay-killed
	t_stop_pid "$relay_pid"
}

# ---------------------------------------------------------------------------

want no-relay && no_relay_case
want bad-code && bad_code_case
want no-room && no_room_case
want room-full && room_full_case
want unreachable && unreachable_case
want relay-killed && relay_killed_case
t_result
