#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Builds the native version with the GNU Makefile (the primary native build)
# into release/: quake2, q2ded, baseq2/game.so and the renderers.
#
#   scripts/build-native.sh               # what this host can build: everything
#                                         # if SDL's development files are there,
#                                         # else only q2ded and the game
#   scripts/build-native.sh --server      # only q2ded and baseq2/game.so
#   scripts/build-native.sh --clean       # make clean first
#   scripts/build-native.sh -- VAR=value  # more make arguments after --
#
# SDL: SDL 3 (pkg-config sdl3) as upstream's default; with only SDL 2
# (sdl2-config) the client is built with WITH_SDL3=no. scripts/setup.sh
# installs the packages. JOBS sets the parallel jobs (default: nproc).
# Adapted from doomlegacy-browser scripts/build-native.sh.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
server=0
clean=0
extra=()
while [ $# -gt 0 ]; do
	case "$1" in
		--server) server=1; shift ;;
		--clean) clean=1; shift ;;
		--) shift; extra=("$@"); break ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "build-native.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
done

args=()
targets=()
if [ "$server" = 1 ]; then
	targets=(server game)
elif pkg-config --exists sdl3 2>/dev/null; then
	targets=(all)
elif command -v sdl2-config >/dev/null 2>&1; then
	targets=(all)
	args+=(WITH_SDL3=no)
else
	echo "build-native.sh: no SDL development files (pkg-config sdl3, sdl2-config): building only q2ded and the game"
	echo "build-native.sh: (scripts/setup.sh installs SDL; --server says this is what you want)"
	targets=(server game)
fi

cd "$root"
[ "$clean" = 1 ] && make --no-print-directory clean
make --no-print-directory -j"${JOBS:-$(nproc)}" "${args[@]}" "${extra[@]}" "${targets[@]}"
echo "build-native.sh: built ${targets[*]} into $root/release"
