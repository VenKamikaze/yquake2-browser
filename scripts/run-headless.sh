#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Runs the native dedicated server (q2ded) on the test data for a bounded
# time, in a temporary home, never as root.
#
#   scripts/run-headless.sh +map demo1                 # 20 s, then stopped
#   scripts/run-headless.sh --timeout 60 -- +set maxclients 4 +map demo1
#   scripts/run-headless.sh --home DIR +map demo1      # keep the home directory
#
# Options (before the game's arguments, or end them with --):
#   --bin FILE      the server (default release/q2ded, scripts/build-native.sh)
#   --data DIR      the data directory, -datadir (default testdata,
#                   scripts/fetch-test-data.sh)
#   --timeout SECS  stop the server after SECS (default 20); the exit status is
#                   then 124, as timeout(1)'s
#   --home DIR      the server's HOME (kept); default: a temporary directory,
#                   deleted afterwards
#
# Quake II refuses to run as root (src/backends/unix/main.c). Run as root, as
# in a container, this starts the server as nobody (and nobody's group) with
# setpriv(1);
# the home directory is made writable for it and the data must be readable.
# The game module is the one next to the server (release/baseq2/game.so). The
# output is the server's own; the exit status is the server's.
# Adapted from doomlegacy-browser scripts/run-headless.sh.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
bin="$root/release/q2ded"
data="$root/testdata"
secs=20
home=""
while [ $# -gt 0 ]; do
	case "$1" in
		--bin) bin="${2:?}"; shift 2 ;;
		--data) data="${2:?}"; shift 2 ;;
		--timeout) secs="${2:?}"; shift 2 ;;
		--home) home="${2:?}"; shift 2 ;;
		--) shift; break ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) break ;;
	esac
done

[ -x "$bin" ] || { echo "run-headless.sh: no server at $bin (run scripts/build-native.sh)" >&2; exit 2; }
[ -f "$data/baseq2/pak0.pak" ] || { echo "run-headless.sh: no $data/baseq2/pak0.pak (run scripts/fetch-test-data.sh)" >&2; exit 2; }
bin="$(cd "$(dirname "$bin")" && pwd)/$(basename "$bin")"
data="$(cd "$data" && pwd)"

made_home=""
if [ -z "$home" ]; then
	made_home="$(mktemp -d "${TMPDIR:-/tmp}/yq2-home.XXXXXX")"
	home="$made_home"
	trap 'rm -rf -- "$made_home"' EXIT
else
	mkdir -p "$home"
fi
home="$(cd "$home" && pwd)"
# The XDG data directory's parents, which the game does not create.
mkdir -p "$home/.local/share"

run=()
if [ "$(id -u)" = 0 ]; then
	command -v setpriv >/dev/null 2>&1 || { echo "run-headless.sh: running as root and no setpriv(1) (util-linux)" >&2; exit 2; }
	group="$(id -gn nobody)"	# nogroup on Debian, nobody on Arch
	chown "nobody:$group" "$home" "$home/.local" "$home/.local/share"
	run=(setpriv --reuid=nobody --regid="$group" --clear-groups)
fi

cd "$home"
status=0
# timeout(1) forwards INT/TERM to the server, so a Ctrl-C stops it too.
HOME="$home" timeout -k 5 "$secs" "${run[@]}" "$bin" -datadir "$data" "$@" || status=$?
[ "$status" = 124 ] && echo "run-headless.sh: stopped after ${secs}s" >&2
exit "$status"
