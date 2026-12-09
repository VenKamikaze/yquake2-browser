#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Installs the packages of the native build (the GNU Makefile, wrapped by
# scripts/build-native.sh) and of the test scripts. The browser build's
# toolchain is scripts/setup-emsdk.sh's.
#
#   scripts/setup.sh              # q2ded, the game, and the client with SDL
#   scripts/setup.sh --server     # only what q2ded and the game need
#
# Supports apt (Debian, Ubuntu) and pacman (Arch). Non-interactive and
# idempotent: packages that are already installed are skipped. Uses sudo when
# not root.
#
# Installs: a C compiler and make, pkg-config, git, curl, unzip (the test
# data), util-linux (setpriv, scripts/run-headless.sh), and for the client
# SDL (SDL 3 where the distribution has it, else SDL 2: scripts/build-native.sh
# then builds with WITH_SDL3=no), OpenGL headers, OpenAL and cURL headers, as
# doc/020_installation.md lists. Node.js (the browser tests) and Chromium with
# Playwright are not installed here.
# Adapted from doomlegacy-browser scripts/setup.sh.
set -euo pipefail

server=0
for arg in "$@"; do
	case "$arg" in
		--server) server=1 ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "setup.sh: unknown option $arg (see --help)" >&2; exit 2 ;;
	esac
done

SUDO=""
if [ "$(id -u)" != 0 ]; then
	command -v sudo >/dev/null 2>&1 || { echo "setup.sh: not root and no sudo: run as root" >&2; exit 1; }
	SUDO="sudo"
fi

if command -v apt-get >/dev/null 2>&1; then
	export DEBIAN_FRONTEND=noninteractive
	pkgs="build-essential pkg-config git curl ca-certificates unzip util-linux"
	$SUDO apt-get update -qq
	if [ "$server" = 0 ]; then
		if apt-cache show libsdl3-dev >/dev/null 2>&1; then
			pkgs="$pkgs libsdl3-dev"
		else
			pkgs="$pkgs libsdl2-dev"
		fi
		pkgs="$pkgs libgl1-mesa-dev libopenal-dev libcurl4-openssl-dev"
	fi
	# shellcheck disable=SC2086
	$SUDO apt-get install -y -qq --no-install-recommends $pkgs
elif command -v pacman >/dev/null 2>&1; then
	pkgs="base-devel pkgconf git curl ca-certificates unzip util-linux"
	if [ "$server" = 0 ]; then
		pkgs="$pkgs sdl3 mesa openal"
	fi
	# shellcheck disable=SC2086
	$SUDO pacman -S --needed --noconfirm $pkgs
else
	echo "setup.sh: neither apt-get nor pacman found: install a C compiler, make, pkg-config, git, curl, unzip," >&2
	echo "setup.sh: and for the client SDL 3 (or 2), OpenGL, OpenAL and cURL headers by hand" >&2
	exit 1
fi

echo "setup.sh: the native build's packages are installed"
