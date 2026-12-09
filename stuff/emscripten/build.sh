#!/usr/bin/env bash
#
# Builds the browser version of Yamagi Quake II:
#
#   build-web/release/quake2.{html,js,wasm}   client, GLES3 renderer built in
#   build-web/release/baseq2/game.wasm        game module (side module)
#   build-web/test/gameload.{js,wasm}         game ABI test (gameload.test.js)
#
#   stuff/emscripten/build.sh [extra CMake configure arguments]
#
# Run stuff/emscripten/setup.sh once before. Environment:
#   DEPS_DIR   as for setup.sh (default: <repo>/build-deps)
#   BUILD_DIR  build directory (default: <repo>/build-web)

set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
BUILD_DIR="${BUILD_DIR:-$root/build-web}"

if [ ! -f "$DEPS_DIR/env.sh" ]; then
	echo "build.sh: $DEPS_DIR/env.sh not found, run stuff/emscripten/setup.sh first" >&2
	exit 1
fi

# shellcheck source=/dev/null
source "$DEPS_DIR/env.sh"

emcmake cmake -S "$root" -B "$BUILD_DIR" -DCMAKE_BUILD_TYPE=Release "$@"
cmake --build "$BUILD_DIR" -j "$(getconf _NPROCESSORS_ONLN 2>/dev/null || echo 2)"
