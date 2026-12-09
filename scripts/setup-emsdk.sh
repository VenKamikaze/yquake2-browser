#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Installs the pinned toolchain for the browser (Emscripten) build:
#
#  - emsdk (git, pinned revision) with Emscripten 6.0.13,
#  - SDL 3 sources (git, pinned tag), used as Emscripten's sdl3 port,
#  - CMake >= 3.31 (from PyPI into a venv, only if the system one is older).
#
# Afterwards it writes $DEPS_DIR/env.sh, which scripts/build-wasm.sh
# sources. The native build's packages are scripts/setup.sh's.
#
#   scripts/setup-emsdk.sh
#   EMSDK_DIR=/opt/emsdk SDL3_DIR=/src/SDL scripts/setup-emsdk.sh
#
# Environment:
#   DEPS_DIR   where everything goes (default: <repo>/build-deps)
#   EMSDK_DIR  emsdk checkout (default: $DEPS_DIR/emsdk); an existing
#              emsdk with the pinned version active is reused as is, one
#              without it is refused unless this script created it
#   SDL3_DIR   SDL 3 checkout (default: $DEPS_DIR/SDL3); an existing
#              checkout of the pinned tag is reused as is
#
# Only git, PyPI and storage.googleapis.com (Emscripten's binaries) are
# contacted, never GitHub archive downloads. Running the script a second
# time does nothing but check.
set -euo pipefail

case "${1:-}" in
	-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
	"") ;;
	*) echo "setup-emsdk.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
esac

EMSDK_COMMIT="d7b4130688bfa348392b921ab04015aa15c4f154"  # emscripten-core/emsdk, 2026-10-20
EMSDK_VERSION="6.0.13"
SDL3_TAG="release-3.4.2"  # must match Emscripten's tools/ports/sdl3.py
CMAKE_MIN="3.31"
CMAKE_PIP_VERSION="3.31.10"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
EMSDK_DIR="${EMSDK_DIR:-$DEPS_DIR/emsdk}"
SDL3_DIR="${SDL3_DIR:-$DEPS_DIR/SDL3}"

mkdir -p "$DEPS_DIR"
DEPS_DIR="$(cd "$DEPS_DIR" && pwd)"

log()
{
	echo "setup-emsdk.sh: $*"
}

# --- emsdk ---------------------------------------------------------------

emsdk_installed()
{
	[ -f "$EMSDK_DIR/emsdk_env.sh" ] &&
	[ -f "$EMSDK_DIR/.emscripten" ] &&
	[ -x "$EMSDK_DIR/upstream/emscripten/emcc" ] &&
	grep -q "\"$EMSDK_VERSION\"" "$EMSDK_DIR/upstream/emscripten/emscripten-version.txt" 2>/dev/null
}

# An emsdk this script did not create (no marker file; an empty directory
# is fine) is only used if it already has the pinned version active; it is
# never modified.
emsdk_marker="$EMSDK_DIR/.git/yq2-setup-managed"

if emsdk_installed; then
	log "emsdk $EMSDK_VERSION found in $EMSDK_DIR"
elif [ -n "$(ls -A "$EMSDK_DIR" 2>/dev/null)" ] && [ ! -f "$emsdk_marker" ]; then
	log "$EMSDK_DIR exists but has no active Emscripten $EMSDK_VERSION, and it was not"
	log "created by this script, so it is left alone. Either run there:"
	log "  ./emsdk install $EMSDK_VERSION && ./emsdk activate $EMSDK_VERSION"
	log "or set EMSDK_DIR to a new directory."
	exit 1
else
	log "installing emsdk $EMSDK_VERSION into $EMSDK_DIR"
	if [ ! -d "$EMSDK_DIR/.git" ]; then
		git init -q "$EMSDK_DIR"
		touch "$emsdk_marker"
		git -C "$EMSDK_DIR" remote add origin https://github.com/emscripten-core/emsdk.git
	fi
	if [ "$(git -C "$EMSDK_DIR" rev-parse -q --verify HEAD 2>/dev/null || true)" != "$EMSDK_COMMIT" ]; then
		git -C "$EMSDK_DIR" fetch -q --depth 1 origin "$EMSDK_COMMIT"
		git -C "$EMSDK_DIR" checkout -q --force "$EMSDK_COMMIT"
	fi
	(cd "$EMSDK_DIR" && ./emsdk install "$EMSDK_VERSION" && ./emsdk activate "$EMSDK_VERSION")
	emsdk_installed || { log "emsdk installation failed"; exit 1; }
fi

# --- SDL 3 ---------------------------------------------------------------

sdl3_checked_out()
{
	[ -f "$SDL3_DIR/include/SDL3/SDL.h" ] &&
	[ "$(git -C "$SDL3_DIR" describe --tags --exact-match 2>/dev/null || true)" = "$SDL3_TAG" ]
}

if sdl3_checked_out; then
	log "SDL $SDL3_TAG found in $SDL3_DIR"
else
	if [ -e "$SDL3_DIR" ]; then
		log "$SDL3_DIR exists but is not an SDL checkout of $SDL3_TAG; remove it or set SDL3_DIR"
		exit 1
	fi
	log "cloning SDL $SDL3_TAG into $SDL3_DIR"
	git -c advice.detachedHead=false clone -q --depth 1 --branch "$SDL3_TAG" \
		https://github.com/libsdl-org/SDL.git "$SDL3_DIR"
fi

# --- CMake ---------------------------------------------------------------

cmake_ok()
{
	local v
	v="$("$1" --version 2>/dev/null | head -n 1 | sed -n 's/^cmake version \([0-9][0-9.]*\).*/\1/p')"
	[ -n "$v" ] && [ "$(printf '%s\n%s\n' "$CMAKE_MIN" "$v" | sort -V | head -n 1)" = "$CMAKE_MIN" ]
}

CMAKE_BIN_DIR=""
if command -v cmake >/dev/null && cmake_ok "$(command -v cmake)"; then
	log "system cmake is recent enough"
elif cmake_ok "$DEPS_DIR/cmake-venv/bin/cmake"; then
	log "cmake found in $DEPS_DIR/cmake-venv"
	CMAKE_BIN_DIR="$DEPS_DIR/cmake-venv/bin"
else
	log "installing cmake $CMAKE_PIP_VERSION from PyPI into $DEPS_DIR/cmake-venv"
	python3 -m venv "$DEPS_DIR/cmake-venv"
	"$DEPS_DIR/cmake-venv/bin/pip" install -q --disable-pip-version-check "cmake==$CMAKE_PIP_VERSION"
	CMAKE_BIN_DIR="$DEPS_DIR/cmake-venv/bin"
	cmake_ok "$CMAKE_BIN_DIR/cmake" || { log "cmake installation failed"; exit 1; }
fi

# --- env.sh --------------------------------------------------------------

env_file="$DEPS_DIR/env.sh"
env_new="$(
	echo "# Generated by scripts/setup-emsdk.sh. Source it before building."
	echo "source \"$EMSDK_DIR/emsdk_env.sh\" >/dev/null 2>&1"
	echo "export EMCC_LOCAL_PORTS=\"sdl3=$SDL3_DIR\""
	if [ -n "$CMAKE_BIN_DIR" ]; then
		echo "export PATH=\"$CMAKE_BIN_DIR:\$PATH\""
	fi
)"

if [ -f "$env_file" ] && [ "$(cat "$env_file")" = "$env_new" ]; then
	log "$env_file is up to date"
else
	printf '%s\n' "$env_new" > "$env_file"
	log "wrote $env_file"
fi

log "done; build with scripts/build-wasm.sh"
