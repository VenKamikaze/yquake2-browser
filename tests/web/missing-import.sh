#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# A game module that imports a function the engine does not export must be
# refused with the function's name, not with a JavaScript TypeError at its
# first call (doc/browser-port/PLAN.md, C2 acceptance 4).
#
#   tests/web/missing-import.sh
#
# Builds a variant of the engine whose export list (scripts/game-abi.txt) lacks
# strtok, which baseq2 uses, into build-web-noabi/ (only the engine: the
# variant's own ABI check of the game would fail, which is the point), puts it
# next to the normal build's page and baseq2/game.wasm, and runs
# tests/web/missing-import.js on it. Needs scripts/build-wasm.sh (the normal
# build) and scripts/fetch-test-data.sh first.
set -euo pipefail
case "${1:-}" in -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;; esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
main="${BUILD_DIR:-$root/build-web}"
variant="$root/build-web-noabi"

[ -f "$main/release/baseq2/game.wasm" ] || { echo "missing-import: no $main/release/baseq2/game.wasm (run scripts/build-wasm.sh)" >&2; exit 2; }
[ -f "$DEPS_DIR/env.sh" ] || { echo "missing-import: no $DEPS_DIR/env.sh (run scripts/setup-emsdk.sh)" >&2; exit 2; }
# shellcheck source=/dev/null
source "$DEPS_DIR/env.sh"

mkdir -p "$variant"
grep -v '^_strtok$' "$root/scripts/game-abi.txt" > "$variant/game-abi-without-strtok.txt"
emcmake cmake -S "$root" -B "$variant" -DCMAKE_BUILD_TYPE=Release \
	-DYQ2_EM_GAME_ABI="$variant/game-abi-without-strtok.txt" >/dev/null
cmake --build "$variant" --target quake2 -j "$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)" >/dev/null

site="$variant/site"
rm -rf "$site"
mkdir -p "$site/baseq2"
cp "$variant/release/quake2.js" "$variant/release/quake2.wasm" "$site/"
# the page as the normal build has it (web/*: the page, its scripts and style)
cp "$root"/web/*.html "$root"/web/*.js "$root"/web/*.css "$site/"
cp "$main/release/baseq2/game.wasm" "$site/baseq2/"

WASM_DIR="$site" exec node "$root/tests/web/missing-import.js"
