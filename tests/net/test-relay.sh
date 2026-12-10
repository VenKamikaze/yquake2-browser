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
#              the server's net_status counts assembled packets; "rcon
#              status" answers and lists a connected room player (its long
#              address once hung the server); and a plain UDP getchallenge
#              to 127.0.0.1:27910 is still answered (mixed)
#   impaired   the same with VNET_IMPAIR on the server and on the probe (a seed
#              each; default lat=30,jit=10,loss=3,dup=2,reorder=3): challenge
#              and connect succeed, the long packet arrives whole, nothing that
#              arrives is corrupted (lost replies are allowed), and vnet says
#              it took the impairment in both processes (one probe run: a
#              lost answer is asked for again, a lost client_connect too)
#   lost-connect  the probe takes the server's first client_connect as lost
#              and sends connect again (same address and qport): the server
#              answers again at once instead of "reconnect rejected: too soon"
#   vanished   a connected player is killed (no disconnect); once the relay
#              has dropped it, the next joiner gets its 10.0.0.N and still
#              gets client_connect at once (joiners use a random port)
#   downloads  a relay player asks q2ded for files: one from an id pak found by
#              its hash (the demo's pak0 under another name) and one from
#              a generated baseq2/pak1.pak (id's name) are refused ("Not
#              sending ..."); one from a third party's pak and a loose file
#              are sent; program code (.wasm, .so, .dll, .dylib in any case,
#              loose or in a third party's pak) is refused to the relay player
#              ("program code ... is never sent"), as are names another
#              file system reads as such a file (a trailing dot or slash, a
#              '~': Windows' short names) and a program extension inside
#              the name (game.dll.bak); plain UDP players get all of them,
#              as before; and the folder rules ignore case (MAPS/x.bsp is
#              refused as maps/x.bsp is, from a numbered pak or with
#              allow_download_maps 0)
#   rejoin     a relay player leaves and connects again at once from the
#              same room address and qport (a page leaving and joining
#              again): the server gives it its old place (the zombie slot)
#              and answers its new netchan at once
#   loading    (plain UDP: the server's own behaviour) a player still
#              loading must not be dropped for what others' joins send it:
#              q2probe A loads the level (--load) and stalls (--stall) as a
#              slow link does: B joins while A has not acknowledged the
#              server's first reply, then A asks for the configstrings
#              without having read the packet B's join sent it (the server
#              writes the nearly full first chunk behind it), and C, D and E
#              join with long names and skins (their configstrings go to A
#              too). Stock Quake II overflowed A's reliable buffer and
#              dropped it ("overflowed"); the server queues what does not
#              fit (its reliable backlog: with developer 1 it logs it), so
#              A gets everything in order and enters the game. Each step
#              waits for its signal (the probe's and the server's lines)
#   client     the native client (release/quake2, SDL 2 or 3, under xvfb-run)
#              joins the room with "connect room:CODE" and enters the game;
#              then a second client is refused by a code that is no room and
#              stops connecting. Skipped (said so) without release/quake2 or
#              xvfb-run.
# Exit status: 0 pass, 1 fail, 2 bad set-up.
# Option parsing, --help, --list and the want/has helpers are adapted from
# doomlegacy-browser tests/net/test-relay.sh.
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
cases="no-relay room impaired lost-connect vanished downloads rejoin loading client"
if [ "$list" = 1 ]; then echo $cases | tr ' ' '\n'; exit 0; fi
want() { [ -z "$only" ] || [[ "$1" =~ $only ]]; }
has() { grep -qaE -- "$2" "$1" 2>/dev/null; }	# has FILE REGEX
hasline() { grep -qaxF -- "$2" "$1" 2>/dev/null; }	# hasline FILE LINE (exactly)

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
	local name="$1" strict="$2" sd code st long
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

	local args=(--relay "$R" --timeout 15 --connect --long 1300 --rcon cvarlist --check-cvarlist)
	[ "$strict" = 1 ] && args+=(--strict)
	T_ENV="${PROBE_ENV:-}" t_probe "$name-probe" "${args[@]}" "room:$code"
	st=$t_status
	local po="$probe_out"
	t_check "$name: the probe joined the room by its code" has "$po" "^Joined room $code as 10\.0\.0\.[0-9]+\.$"
	t_check "$name: challenge" has "$po" '^probe: challenge [0-9]+$'
	t_check "$name: client_connect" has "$po" '^probe: client_connect$'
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
	t_probe "$name-status" --relay "$R" --timeout 10 --rcon net_status "room:$code"
	local assembled
	assembled="$(sed -n 's/^  received [0-9]* (whole [0-9]*, assembled \([0-9]*\)).*/\1/p' "$probe_out" | head -1)"
	t_check "$name: the server's net_status shows its room and packets it assembled (${assembled:-none})" \
		bash -c 'grep -qa "^host room: in the room $1 as 10.0.0.1" "$2" && [ "${3:-0}" -ge 1 ]' _ "$code" "$probe_out" "$assembled"

	if [ "$name" = room ]; then
		# "status" lists a player whose address (room:CODE/10.0.0.N:PORT) is
		# longer than its column; the padding loop once never ended there
		t_probe_bg "$name-player" --relay "$R" --timeout 10 --connect --hold 20000 "room:$code"
		local pp=$probe_pid ppo="$probe_out"
		t_wait_for "$ppo" '^probe: client_connect$' 10
		t_probe "$name-rcon-status" --relay "$R" --timeout 10 --rcon status "room:$code"
		t_check "$name: rcon status answers and lists the room player (status $t_status)" \
			has "$probe_out" "^ *[0-9]+ +[0-9-]+ +CNCT q2probe +[0-9]+ room:$code/10\.0\.0\.[0-9]+:[0-9]+ +[0-9]+$"
		t_stop_pid "$pp"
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

# host_room NAME [relay flags...]: a relay and a q2ded hosting a room on it;
# sets R, code, sd (status 1 if no room code came)
host_room() {
	local name="$1"; shift
	t_start_relay "$@"
	R="127.0.0.1:$relay_port"
	t_q2ded "$name-srv" +set net_relay_udp "$R" +set maxclients 4 +set deathmatch 1 +set rcon_password x +map demo1
	sd="$srv_dir"
	if ! code="$(t_room_code "$sd/out.txt" 20)"; then
		t_bad "$name: the server printed a room code"
		stop_server "$name"; t_stop_pid "$relay_pid"
		return 1
	fi
}

lost_connect_case() {
	t_note "lost-connect: the server's first client_connect is lost"
	local R code sd t0
	host_room lost-connect || return
	# the probe ignores the first answer, as if lost, and sends connect
	# again from the same address and qport, as the client does
	t0=$SECONDS
	t_probe lost-connect --relay "$R" --timeout 15 --connect --drop-connect 1 "room:$code"
	t_check "lost-connect: the first client_connect was taken as lost" \
		has "$probe_out" '^probe: ignored a client_connect'
	t_check "lost-connect: the repeated connect is answered ($((SECONDS - t0)) s, status $t_status)" \
		bash -c 'grep -qa "^probe: client_connect$" "$1" && [ "$2" = 0 ] && [ "$3" -le 6 ]' _ "$probe_out" "$t_status" "$((SECONDS - t0))"
	t_check "lost-connect: the server kept one player for it, not two" \
		test "$(grep -ac '^q2probe connected' "$sd/out.txt")" = 1
	stop_server lost-connect
	t_stop_pid "$relay_pid"
}

vanished_case() {
	t_note "vanished: a player vanishes without a disconnect, the next one joins"
	local R code sd t0 a b
	# the relay drops a silent member after 3 s, so the next joiner gets
	# the vanished player's 10.0.0.N
	host_room vanished -keepalive 1s -session-timeout 3s || return
	t_probe_bg vanished-a --relay "$R" --timeout 10 --connect --hold 60000 "room:$code"
	local pa=$probe_pid ao="$probe_out"
	t_wait_for "$ao" '^probe: client_connect$' 10
	t_check "vanished: player A is in" has "$ao" '^probe: client_connect$'
	kill -KILL "$pa" 2>/dev/null; wait "$pa" 2>/dev/null
	sleep 5
	t0=$SECONDS
	t_probe vanished-b --relay "$R" --timeout 15 --connect "room:$code"
	a="$(sed -n 's/^Joined room .* as \(10\.0\.0\.[0-9]*\)\.$/\1/p' "$ao")"
	b="$(sed -n 's/^Joined room .* as \(10\.0\.0\.[0-9]*\)\.$/\1/p' "$probe_out")"
	t_check "vanished: B got A's address ($a, $b): the case that matters" test -n "$a" -a "$a" = "$b"
	t_check "vanished: B gets client_connect at once ($((SECONDS - t0)) s, status $t_status)" \
		bash -c 'grep -qa "^probe: client_connect$" "$1" && [ "$2" = 0 ] && [ "$3" -le 5 ]' _ "$probe_out" "$t_status" "$((SECONDS - t0))"
	stop_server vanished
	t_stop_pid "$relay_pid"
}

downloads_case() {
	t_note "downloads: files from id's paks never go to a relay player; third-party paks' and loose files do; plain UDP unchanged"
	local R code sd pakfile=models/items/armor/body/tris.md2 loose=models/q2probe/loose.md2
	local idfile=models/q2probe/idname.md2 thirdfile=models/q2probe/third.md2 home
	home="$t_tmp/downloads-srv/.local/share/YamagiQ2/baseq2"
	# a loose file in the server's own game directory (its home, searched first)
	mkdir -p "$home/models/q2probe"
	head -c 3000 /dev/urandom > "$home/$loose"
	# (b) a generated stand-in with id's name pak1.pak in an id game directory
	python3 "$root/tests/net/mkpak.py" "$home/pak1.pak" "$idfile=3000"
	# (a) the demo's pak0 under another name: only its hash (MD5 first, then SHA-256) says whose it is
	# loose id data (cinematics, music) in the server's game directory
	mkdir -p "$home/video" "$home/music"
	head -c 3000 /dev/urandom > "$home/video/ntro.cin"
	head -c 3000 /dev/urandom > "$home/music/track02.ogg"
	cp "$q2_data/baseq2/pak0.pak" "$home/renamed-demo.pak"
	# a third party's pak (no id name, no id hash): its files are sent
	python3 "$root/tests/net/mkpak.py" "$home/thirdparty.pak" "$thirdfile=1500000"
	# a third party's map (not in a protected, numbered pak): allow_download_maps decides
	python3 "$root/tests/net/mkpak.py" "$home/thirdmaps.pak" "maps/q2probe.bsp=3000"
	# and a map in a numbered pak (protected: its maps are never offered), not an id name
	python3 "$root/tests/net/mkpak.py" "$home/pak5.pak" "maps/q2prot.bsp=3000"
	host_room downloads || return
	t_probe downloads-pak --relay "$R" --timeout 10 --connect --download "$pakfile" "room:$code"
	t_check "downloads: a relay player is refused a file from a renamed copy of the demo pak0 (by hash)" \
		has "$probe_out" "^probe: download $pakfile: refused$"
	t_check "downloads: the server says why: the file is in renamed-demo.pak, whose MD5 is an id pak's" \
		has "$sd/out.txt" "^Not sending $pakfile to q2probe: it is in .*renamed-demo\\.pak, an id Software pak \\(its MD5 is that of an id pak\\)"
	t_probe downloads-id --relay "$R" --timeout 10 --connect --download "$idfile" "room:$code"
	t_check "downloads: a relay player is refused a file from a stand-in baseq2/pak1.pak (by name)" \
		has "$probe_out" "^probe: download $idfile: refused$"
	t_check "downloads: the server says why: id's name in an id game directory" \
		has "$sd/out.txt" "^Not sending $idfile to q2probe: it is in .*baseq2/pak1\\.pak, an id Software pak \\(it has id's name"
	t_probe downloads-third --relay "$R" --timeout 10 --connect --download "$thirdfile" "room:$code"
	t_check "downloads: a file from a third-party pak is sent to a relay player" \
		has "$probe_out" "^probe: download $thirdfile: sent, 1024 bytes in the first chunk"
	t_probe downloads-loose --relay "$R" --timeout 10 --connect --download "$loose" "room:$code"
	t_check "downloads: a loose file is sent to a relay player" \
		has "$probe_out" "^probe: download $loose: sent, 1024 bytes in the first chunk"
	t_probe downloads-video --relay "$R" --timeout 10 --connect --download video/ntro.cin "room:$code"
	t_check "downloads: a relay player is refused a loose video/ file" \
		has "$probe_out" "^probe: download video/ntro.cin: refused$"
	t_probe downloads-music --relay "$R" --timeout 10 --connect --download music/track02.ogg "room:$code"
	t_check "downloads: a relay player is refused a loose music/ file" \
		has "$probe_out" "^probe: download music/track02.ogg: refused$"
	t_check "downloads: the server says why for video and music" \
		has "$sd/out.txt" "^Not sending music/track02.ogg to q2probe: video and music files are never sent to relay players"
	t_probe downloads-udp-video --timeout 10 --connect --download video/ntro.cin udp:127.0.0.1:27910
	t_check "downloads: a plain UDP player still gets a loose video/ file" \
		has "$probe_out" "^probe: download video/ntro.cin: sent, [0-9]+ bytes in the first chunk"
	t_probe downloads-udp --timeout 10 --connect --connect --download "$pakfile" udp:127.0.0.1:27910
	t_check "downloads: a plain UDP player still gets the file from the pak" \
		has "$probe_out" "^probe: download $pakfile: sent, [0-9]+ bytes in the first chunk"
	t_probe downloads-udp-id --timeout 10 --connect --download "$idfile" udp:127.0.0.1:27910
	t_check "downloads: a plain UDP player still gets the file from the id-named pak" \
		has "$probe_out" "^probe: download $idfile: sent, [0-9]+ bytes in the first chunk"
	# the folder rules ignore case, as pak lookups (and Windows) do: "MAPS/" is "maps/"
	t_probe downloads-udp-maps-pak --timeout 10 --connect --download MAPS/q2prot.bsp udp:127.0.0.1:27910
	t_check "downloads: MAPS/q2prot.bsp (another case) is refused: maps never come from a numbered (protected) pak" \
		has "$probe_out" "^probe: download MAPS/q2prot.bsp: refused$"
	t_probe downloads-udp-maps-third --timeout 10 --connect --download maps/q2probe.bsp udp:127.0.0.1:27910
	t_check "downloads: maps/q2probe.bsp from a third party's pak is sent while allow_download_maps is 1" \
		has "$probe_out" "^probe: download maps/q2probe.bsp: sent, [0-9]+ bytes in the first chunk"
	t_probe downloads-maps-off --timeout 10 --rcon "set allow_download_maps 0" udp:127.0.0.1:27910
	t_probe downloads-udp-maps-off --timeout 10 --connect --download MAPS/q2probe.bsp udp:127.0.0.1:27910
	t_check "downloads: with allow_download_maps 0, MAPS/q2probe.bsp (another case, a third party's pak) is refused" \
		has "$probe_out" "^probe: download MAPS/q2probe.bsp: refused$"
	t_probe downloads-maps-on --timeout 10 --rcon "set allow_download_maps 1" udp:127.0.0.1:27910
	t_check "downloads: the server refused exactly the two id-pak files and the video and music file to the relay player" \
		test "$(grep -ac '^Not sending' "$sd/out.txt")" = 4
	stop_server downloads
	t_stop_pid "$relay_pid"
	# program code, in a room of its own (a room has at most 8 members, and
	# a probe that left keeps its place for a while)
	home="$t_tmp/downloads-code-srv/.local/share/YamagiQ2/baseq2"
	mkdir -p "$home/bin" "$home/code"
	# in a third party's pak, and loose in the server's game directory
	python3 "$root/tests/net/mkpak.py" "$home/thirdparty.pak" \
		"mymod/game.wasm=3000" "code/LIBX.DyLib=2000" "code/libq.so.1=2000"
	head -c 3000 /dev/urandom > "$home/bin/game.so"
	head -c 3000 /dev/urandom > "$home/code/GAMEX86.DLL"
	host_room downloads-code || return
	local code_file
	for code_file in mymod/game.wasm code/LIBX.DyLib code/libq.so.1 bin/game.so code/GAMEX86.DLL; do
		t_probe "downloads-code-${code_file//\//-}" --relay "$R" --timeout 10 --connect --download "$code_file" "room:$code"
		t_check "downloads: a relay player is refused program code: $code_file" \
			has "$probe_out" "^probe: download $code_file: refused$"
	done
	t_check "downloads: the server says why for program code" \
		has "$sd/out.txt" "^Not sending mymod/game\\.wasm to q2probe: program code \\(game modules, libraries\\) is never sent to relay players"
	t_probe downloads-udp-code --timeout 10 --connect --download mymod/game.wasm udp:127.0.0.1:27910
	t_check "downloads: a plain UDP player still gets a .wasm from the pak (unchanged)" \
		has "$probe_out" "^probe: download mymod/game.wasm: sent, [0-9]+ bytes in the first chunk"
	t_probe downloads-udp-so --timeout 10 --connect --download bin/game.so udp:127.0.0.1:27910
	t_check "downloads: a plain UDP player still gets a loose .so (unchanged)" \
		has "$probe_out" "^probe: download bin/game.so: sent, [0-9]+ bytes in the first chunk"
	t_check "downloads: the server refused exactly the five program files to the relay player" \
		test "$(grep -ac '^Not sending' "$sd/out.txt")" = 5
	stop_server downloads-code
	t_stop_pid "$relay_pid"
	# names another host's file system reads as a program file (Windows drops a
	# trailing dot, has 8.3 short names), and a program extension inside the
	# name: refused whether the file is there or not, in a room of their own
	home="$t_tmp/downloads-names-srv/.local/share/YamagiQ2/baseq2"
	mkdir -p "$home/code"
	head -c 3000 /dev/urandom > "$home/code/game.dll.bak"
	head -c 3000 /dev/urandom > "$home/code/notes.md2"
	host_room downloads-names || return
	for code_file in mymod/game.wasm. mymod/GAME~1.WAS mymod/game.wasm/ code/game.dll.bak code/.so; do
		t_probe "downloads-name-${code_file//[\/~]/-}" --relay "$R" --timeout 10 --connect --download "$code_file" "room:$code"
		t_check "downloads: a relay player is refused the name $code_file" \
			hasline "$probe_out" "probe: download $code_file: refused"
	done
	for code_file in mymod/game.wasm. mymod/GAME~1.WAS mymod/game.wasm/; do
		t_check "downloads: the server says why for $code_file (a name another file system reads as another file)" \
			hasline "$sd/out.txt" "Not sending $code_file to q2probe: a name that ends in a dot, a space or a slash, or has a '~', is never sent to relay players."
	done
	for code_file in code/game.dll.bak code/.so; do
		t_check "downloads: the server says why for $code_file (a program extension in the name)" \
			hasline "$sd/out.txt" "Not sending $code_file to q2probe: program code (game modules, libraries) is never sent to relay players."
	done
	t_probe downloads-name-ok --relay "$R" --timeout 10 --connect --download code/notes.md2 "room:$code"
	t_check "downloads: an ordinary loose file beside them is still sent" \
		has "$probe_out" "^probe: download code/notes\\.md2: sent, 1024 bytes in the first chunk"
	stop_server downloads-names
	t_stop_pid "$relay_pid"
}

rejoin_case() {
	t_note "rejoin: a relay player leaves and connects again at once (same address and qport)"
	local R code sd t0 loose=models/q2probe/loose.md2
	mkdir -p "$t_tmp/rejoin-srv/.local/share/YamagiQ2/baseq2/models/q2probe"
	head -c 300 /dev/urandom > "$t_tmp/rejoin-srv/.local/share/YamagiQ2/baseq2/$loose"
	host_room rejoin || return
	t0=$SECONDS
	t_probe rejoin --relay "$R" --timeout 10 --connect --qport 4242 --download "$loose" --rejoin "room:$code"
	t_check "rejoin: connected again ($((SECONDS - t0)) s, status $t_status)" \
		has "$probe_out" '^probe: client_connect again$'
	t_check "rejoin: the server gave the player its old place" \
		has "$sd/out.txt" '^room:[A-Z2-9]{6}/10\.0\.0\.[0-9]+:[0-9]+:reconnect \(its old place\)$'
	t_check "rejoin: the new netchan is answered at once (both downloads in $((SECONDS - t0)) s, at most 1)" \
		bash -c '[ "$(grep -ac "^probe: download .*: sent" "$1")" = 2 ] && [ "$2" = 0 ] && [ "$3" -le 1 ]' _ "$probe_out" "$t_status" "$((SECONDS - t0))"
	stop_server rejoin
	t_stop_pid "$relay_pid"
}

loading_case() {
	t_note "loading: players joining while another is still loading do not get it dropped"
	local sd a ao j pids=() t0 long
	# developer 1: the server logs each request (Configstrings(N) from)
	# and the start of a client's reliable backlog
	t_q2ded loading-srv +set developer 1 +set maxclients 8 +set deathmatch 1 +set rcon_password x +map demo1
	sd="$srv_dir"
	# wait for the server to answer (a probe asks every second)
	t_probe loading-up --timeout 20 udp:127.0.0.1:27910
	t0=$SECONDS
	t_probe_bg loading-a --timeout 20 --connect --name LoaderA --load --stall udp:127.0.0.1:27910
	a=$probe_pid ao="$probe_out"
	if ! t_wait_for "$ao" '^probe: load: stalled$' 15; then
		t_bad "loading: A got the server's first reply and stalled"; cat "$ao"
		t_stop_pid "$a"; stop_server loading; return
	fi
	# B joins: its configstring goes to A in a reliable packet A won't read
	t_probe_bg loading-b --timeout 15 --connect --name JoinerBravoLong --skin "female/athena-with-a-long-skin-name-x" --hold 30000 udp:127.0.0.1:27910
	pids+=("$probe_pid")
	t_wait_for "$probe_out" '^probe: client_connect$' 10
	t_check "loading: B's configstring reached A in a reliable packet A leaves unread" \
		t_wait_for "$ao" '^probe: load: a reliable packet waits$' 10
	# A asks for the configstrings, acknowledging only the first reply:
	# the server writes the chunk behind the unacknowledged packet
	kill -USR1 "$a"
	t_wait_for "$ao" '^probe: load: asked, stalled$' 10
	t_check "loading: the server took A's request (the chunk now waits in A's buffer)" \
		t_wait_for "$sd/out.txt" '^Configstrings\(0\) from LoaderA$' 10
	# C, D and E join meanwhile (long names and skins)
	for j in Charlie Delta Echo; do
		long="Joiner${j}Long"
		t_probe_bg "loading-$j" --timeout 15 --connect --name "${long:0:15}" --skin "male/a-long-skin-name-for-$j-0123456789" --hold 30000 udp:127.0.0.1:27910
		pids+=("$probe_pid")
		t_wait_for "$probe_out" '^probe: client_connect$' 10
	done
	# their configstrings did not fit: queued for A (stock: A overflowed)
	t_wait_for "$sd/out.txt" '^Reliable backlog for LoaderA: |^LoaderA overflowed' 10
	t_check "loading: the server queued what did not fit for A (its reliable backlog)" \
		has "$sd/out.txt" '^Reliable backlog for LoaderA: [0-9]+ bytes wait to be sent, [0-9]+ more queued$'
	kill -USR1 "$a"
	t_wait_pid "$a" 30
	t_check "loading: A entered the game (status $t_status, $((SECONDS - t0)) s)" \
		bash -c '[ "$1" = 0 ] && grep -qa "^probe: load: in the game" "$2"' _ "$t_status" "$ao"
	t_check "loading: the server says A entered the game" has "$sd/out.txt" '^LoaderA entered the game'
	t_check "loading: the server dropped nobody for an overflow" \
		bash -c '! grep -qaE "overflowed|Outgoing message overflow" "$1"' _ "$sd/out.txt"
	t_check "loading: the four joiners connected" \
		test "$(grep -acE '^Joiner[A-Za-z]* connected' "$sd/out.txt")" = 4
	grep -aE '^probe: load:' "$ao" | sed 's/^/       /'
	for j in "${pids[@]}"; do t_stop_pid "$j"; done
	stop_server loading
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
# in $t_tmp/NAME; sets client_pid and client_dir. xvfb-run's own directory
# goes in $t_tmp (TMPDIR): stopped by a signal, xvfb-run leaves it behind.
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
	( ulimit -f 262144; cd "$client_dir" && exec env HOME="$client_dir" TMPDIR="$t_tmp" SDL_AUDIODRIVER=dummy \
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
want lost-connect && lost_connect_case
want vanished && vanished_case
want downloads && downloads_case
want rejoin && rejoin_case
want loading && loading_case
want client && client_case
t_result
