#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Builds the browser version of Yamagi Quake II into build-web/release/:
#
#   quake2.{js,wasm}       engine (client, server, GLES3 renderer built in)
#   baseq2/game.wasm       game module (side module, loaded with dlopen)
#   {ctf,xatrix,rogue}/game.wasm  the official addons' game modules, built
#                          from the sources scripts/fetch-addons.sh fetches
#                          (and each checked by scripts/check-game-abi.sh)
#   index.html, page.js,   the page, copied from web/ (scripts/serve-wasm.sh
#   lobby.js, page.css,    serves the directory)
#   config.js
#
# and the game ABI test into build-web/test/gameload.{js,wasm}
# (node tests/web/gameload.js).
#
#   scripts/build-wasm.sh [extra CMake configure arguments]
#   scripts/build-wasm.sh clean        # remove the build directory
#
# Run scripts/setup-emsdk.sh once before. Environment:
#   DEPS_DIR   as for setup-emsdk.sh (default: <repo>/build-deps)
#   BUILD_DIR  build directory (default: <repo>/build-web)
#   NO_ADDONS  set to 1 to build only baseq2 (no git access needed)
#   JOBS       parallel jobs (default: the number of CPUs)
#
# web/config.js is copied too: a deployed site edits its own copy, not
# build-web/release/config.js, which every build overwrites.
# Adapted from doomlegacy-browser scripts/build-wasm.sh (copying the page into
# the build output, clean); the build itself is CMake's (C1).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
BUILD_DIR="${BUILD_DIR:-$root/build-web}"

case "${1:-}" in
	-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
	clean) rm -rf "$BUILD_DIR"; echo "build-wasm.sh: removed $BUILD_DIR"; exit 0 ;;
esac

if [ ! -f "$DEPS_DIR/env.sh" ]; then
	echo "build-wasm.sh: $DEPS_DIR/env.sh not found, run scripts/setup-emsdk.sh first" >&2
	exit 1
fi

# shellcheck source=/dev/null
source "$DEPS_DIR/env.sh"

# -DYQ2_ADDONS_DIR= with nothing in it also clears a directory an earlier build cached (and the
# configure step removes release/<addon>/ of every addon that is not built)
addons=(-DYQ2_ADDONS_DIR=)
if [ "${NO_ADDONS:-0}" != 1 ]; then
	# git only, and nothing at all when the pinned checkouts are there
	if ! DEPS_DIR="$DEPS_DIR" "$root/scripts/fetch-addons.sh"; then
		echo "build-wasm.sh: the addon sources could not be fetched (no network?): NO_ADDONS=1 scripts/build-wasm.sh builds without ctf, xatrix and rogue" >&2
		exit 1
	fi
	addons=(-DYQ2_ADDONS_DIR="$DEPS_DIR/addons")
fi

emcmake cmake -S "$root" -B "$BUILD_DIR" -DCMAKE_BUILD_TYPE=Release "${addons[@]}" "$@"
cmake --build "$BUILD_DIR" -j "${JOBS:-$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)}"

# The page. Copied, not linked: the release directory is what gets deployed.
cp "$root"/web/*.html "$root"/web/*.js "$root"/web/*.css "$BUILD_DIR/release/"
echo "build-wasm.sh: built $BUILD_DIR/release (serve it with scripts/serve-wasm.sh)"
