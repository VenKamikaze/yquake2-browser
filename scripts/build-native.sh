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
#   scripts/build-native.sh --addons      # also ctf, xatrix and rogue: fetches
#                                         # them (scripts/fetch-addons.sh), builds
#                                         # each with its own Makefile and puts
#                                         # game.so in release/<name>/
#   scripts/build-native.sh --addons-only # only those three
#   scripts/build-native.sh -- VAR=value  # more make arguments after --
#
# SDL: SDL 3 (pkg-config sdl3) as upstream's default; with only SDL 2
# (sdl2-config) the client is built with WITH_SDL3=no. scripts/setup.sh
# installs the packages. JOBS sets the parallel jobs (default: nproc).
# DEPS_DIR (default: <repo>/build-deps) is where the addon sources go.
# Adapted from doomlegacy-browser scripts/build-native.sh.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
server=0
clean=0
addons=0
only_addons=0
extra=()
while [ $# -gt 0 ]; do
	case "$1" in
		--server) server=1; shift ;;
		--clean) clean=1; shift ;;
		--addons) addons=1; shift ;;
		--addons-only) addons=1; only_addons=1; shift ;;
		--) shift; extra=("$@"); break ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "build-native.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
done

args=()
targets=()
if [ "$only_addons" = 1 ]; then
	:
elif [ "$server" = 1 ]; then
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
if [ "${#targets[@]}" -gt 0 ]; then
	[ "$clean" = 1 ] && make --no-print-directory clean
	make --no-print-directory -j"${JOBS:-$(nproc)}" "${args[@]}" "${extra[@]}" "${targets[@]}"
	echo "build-native.sh: built ${targets[*]} into $root/release"
fi

if [ "$addons" = 1 ]; then
	export DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
	"$root/scripts/fetch-addons.sh"
	for name in ctf xatrix rogue; do
		dir="$DEPS_DIR/addons/$name"
		[ "$clean" = 1 ] && make --no-print-directory -C "$dir" clean
		make --no-print-directory -C "$dir" -j"${JOBS:-$(nproc)}" "${extra[@]}"
		mkdir -p "$root/release/$name"
		cp "$dir/release/game.so" "$root/release/$name/game.so"
		echo "build-native.sh: built $root/release/$name/game.so"
	done
fi
