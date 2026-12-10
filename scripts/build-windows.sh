#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Cross-compiles the native Windows version on Linux with MinGW-w64, through
# the GNU Makefile as upstream builds it with MinGW, and packs it into a zip:
#
#   scripts/build-windows.sh               # WITH_VNET=yes: quake2.exe, yquake2.exe, q2ded.exe,
#                                          # the renderers, baseq2/game.dll, and the zip
#   scripts/build-windows.sh --no-vnet     # the same with WITH_VNET=no
#   scripts/build-windows.sh --both        # both of them
#   scripts/build-windows.sh --server      # only q2ded.exe and baseq2/game.dll (no SDL is built)
#   scripts/build-windows.sh --addons      # also ctf, xatrix and rogue (scripts/fetch-addons.sh),
#                                          # each with its own Makefile, into <name>/game.dll
#   scripts/build-windows.sh --no-zip      # build only
#   scripts/build-windows.sh --clean       # remove the build trees first (not the dependencies)
#   scripts/build-windows.sh -- VAR=value  # more make arguments after --
#
# Needs the MinGW-w64 cross compiler (Debian/Ubuntu: apt-get install mingw-w64; Arch: pacman -S
# mingw-w64-gcc), cmake (SDL's build), pkg-config, git, make and python3 (the zip).
#
# Dependencies, all under $DEPS_DIR (default <repo>/build-deps, git-ignored), never in the sources:
#   SDL 3 at the tag SDL3_TAG below (the same as scripts/setup-emsdk.sh): an existing checkout in
#   $SDL3_DIR (default $DEPS_DIR/SDL3, shared with setup-emsdk.sh) or a git clone there; built with
#   SDL's own MinGW toolchain file into $DEPS_DIR/windows/sdl3-<host> (SDL3.dll and its import
#   library). Rebuilt only when that install is missing.
#   cURL and OpenAL are not used: the build has WITH_CURL=no (no HTTP downloads; files come from
#   the server as in stock Quake II) and WITH_OPENAL=no (sound through SDL).
#
# Output, under $OUT_DIR (default <repo>/build-windows, git-ignored), so a Linux build in release/
# is never touched:
#   vnet/release/ or novnet/release/   what make built, with SDL3.dll (a tree of links to Makefile,
#                                      src, ext and stuff, so make's build/ and release/ are its own)
#   addons/<name>/                     the addons' trees (shared by both: game.dll has no vnet)
#   dist/yquake2-windows-VERSION-ARCH[-novnet].zip (+ .sha256)
#
# The zip holds one directory with the programs, SDL3.dll, LICENSE (GPL-2.0, this software),
# LICENSE.SDL3.txt (zlib), LICENSE.vnet (MIT, only when vnet is linked), README.txt and SHA256SUMS.
# No game data: a file with a pak's or a zip's header, or named *.pak/*.pkz, stops the script.
# VERSION and the entries' time stamps follow scripts/package-release.sh (git describe, SOURCE_DATE_EPOCH);
# the programs carry their link time, so two builds give different zips.
#
# Environment: MINGW_CHOST (default x86_64-w64-mingw32; i686-w64-mingw32 for 32 bit), JOBS
# (default nproc), DEPS_DIR, SDL3_DIR, OUT_DIR, VERSION (in the zip's name). The programs need only
# Windows' own DLLs and SDL3.dll (libgcc is linked statically, and the compiler's win32 thread model
# needs no libwinpthread).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SDL3_TAG="release-3.4.2"	# as scripts/setup-emsdk.sh
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
SDL3_DIR="${SDL3_DIR:-$DEPS_DIR/SDL3}"
OUT_DIR="${OUT_DIR:-$root/build-windows}"
chost="${MINGW_CHOST:-x86_64-w64-mingw32}"
jobs="${JOBS:-$(nproc)}"

variants=(vnet)
server=0
addons=0
zip=1
clean=0
extra=()
while [ $# -gt 0 ]; do
	case "$1" in
		--no-vnet) variants=(novnet); shift ;;
		--both) variants=(vnet novnet); shift ;;
		--server) server=1; shift ;;
		--addons) addons=1; shift ;;
		--no-zip) zip=0; shift ;;
		--clean) clean=1; shift ;;
		--) shift; extra=("$@"); break ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "build-windows.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
done

log() { echo "build-windows.sh: $*"; }
die() { echo "build-windows.sh: $*" >&2; exit 1; }

case "$chost" in
	x86_64-w64-mingw32) arch=x86_64; sdl_toolchain=cmake-toolchain-mingw64-x86_64.cmake ;;
	i686-w64-mingw32) arch=i386; sdl_toolchain=cmake-toolchain-mingw64-i686.cmake ;;
	*) die "MINGW_CHOST must be x86_64-w64-mingw32 or i686-w64-mingw32, not $chost" ;;
esac
cc="$chost-gcc"
windres="$chost-windres"
command -v "$cc" >/dev/null && command -v "$windres" >/dev/null ||
	die "no MinGW-w64 cross compiler ($cc, $windres): apt-get install mingw-w64 (Debian, Ubuntu) or pacman -S mingw-w64-gcc (Arch)"
pkg_config="$(command -v pkg-config || command -v pkgconf || true)"
[ -n "$pkg_config" ] || die "pkg-config not found"
for tool in git make python3; do command -v "$tool" >/dev/null || die "$tool not found"; done

# GCC's -dumpversion is "13-win32" for Debian's MinGW-w64; the addons' Makefiles (upstream's, not
# changed here) compare it as a number, so they get the number (the engine's Makefile drops the suffix).
ccver="$("$cc" -dumpversion)"; ccver="${ccver%%-*}"

# --- SDL 3 -------------------------------------------------------------------

sdl_prefix="$DEPS_DIR/windows/sdl3-$chost"
sdl_stamp="$sdl_prefix/.built-from-$SDL3_TAG"
if [ "$server" = 0 ] && [ ! -f "$sdl_stamp" ]; then
	command -v cmake >/dev/null || die "cmake not found (SDL's build needs it)"
	if [ -f "$SDL3_DIR/include/SDL3/SDL.h" ] &&
		[ "$(git -C "$SDL3_DIR" describe --tags --exact-match 2>/dev/null || true)" = "$SDL3_TAG" ]; then
		log "SDL $SDL3_TAG found in $SDL3_DIR"
	elif [ -e "$SDL3_DIR" ]; then
		die "$SDL3_DIR exists but is not an SDL checkout of $SDL3_TAG; remove it or set SDL3_DIR"
	else
		log "cloning SDL $SDL3_TAG into $SDL3_DIR"
		git -c advice.detachedHead=false clone -q --depth 1 --branch "$SDL3_TAG" \
			https://github.com/libsdl-org/SDL.git "$SDL3_DIR"
	fi
	log "building SDL $SDL3_TAG for $chost into $sdl_prefix"
	sdl_build="$DEPS_DIR/windows/sdl3-build-$chost"
	rm -rf "$sdl_build" "$sdl_prefix"
	mkdir -p "$DEPS_DIR/windows"
	cmake -S "$SDL3_DIR" -B "$sdl_build" -DCMAKE_TOOLCHAIN_FILE="$SDL3_DIR/build-scripts/$sdl_toolchain" \
		-DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$sdl_prefix" -DSDL_SHARED=ON -DSDL_STATIC=OFF \
		-DSDL_TEST_LIBRARY=OFF -DSDL_TESTS=OFF -DSDL_EXAMPLES=OFF > "$DEPS_DIR/windows/sdl3-$chost.log" 2>&1 ||
		die "SDL's configure failed: see $DEPS_DIR/windows/sdl3-$chost.log"
	cmake --build "$sdl_build" -j"$jobs" >> "$DEPS_DIR/windows/sdl3-$chost.log" 2>&1 &&
		cmake --install "$sdl_build" >> "$DEPS_DIR/windows/sdl3-$chost.log" 2>&1 ||
		die "SDL's build failed: see $DEPS_DIR/windows/sdl3-$chost.log"
	[ -f "$sdl_prefix/bin/SDL3.dll" ] || die "no $sdl_prefix/bin/SDL3.dll after SDL's build"
	cp "$SDL3_DIR/LICENSE.txt" "$sdl_prefix/LICENSE.txt"
	touch "$sdl_stamp"
fi

# --- the engine --------------------------------------------------------------

# make's own arguments for the cross build. INCLUDE and LDFLAGS are emptied in the environment:
# the Makefile's Windows defaults (-I/usr/include, -L/usr/lib) are MSYS2's and would mix the
# build host's headers in (from the environment, the Makefile's own additions still apply).
make_args=(YQ2_OSTYPE=Windows MINGW_CHOST="$chost" CC="$cc" WINDRES="$windres" WITH_CURL=no WITH_OPENAL=no)
if [ "$server" = 1 ]; then
	targets=(config server game)
	make_args+=(PKG_CONFIG=true)	# the Makefile asks for SDL's flags even when they are not used
else
	targets=(config client server game ref_gl1 ref_gl3 ref_gles3 ref_soft)
	make_args+=(PKG_CONFIG="$pkg_config")
fi

link_tree() {	# link_tree DIR SOURCE NAMES...: DIR holds links to SOURCE/NAME
	local dir="$1" src="$2" n; shift 2
	mkdir -p "$dir"
	for n in "$@"; do ln -sfn "$src/$n" "$dir/$n"; done
}

for v in "${variants[@]}"; do
	tree="$OUT_DIR/$v"
	[ "$clean" = 1 ] && rm -rf "$tree"
	link_tree "$tree" "$root" Makefile src ext stuff
	vnet=yes; [ "$v" = novnet ] && vnet=no
	log "make (WITH_VNET=$vnet) in $tree"
	env INCLUDE= LDFLAGS= PKG_CONFIG_LIBDIR="$sdl_prefix/lib/pkgconfig" \
		make --no-print-directory -C "$tree" -j"$jobs" "${make_args[@]}" WITH_VNET="$vnet" "${extra[@]}" "${targets[@]}"
	# SDL3.dll next to the programs, so the build directory runs as it is
	[ "$server" = 1 ] || cp -p "$sdl_prefix/bin/SDL3.dll" "$tree/release/SDL3.dll"
done

# --- the addons --------------------------------------------------------------

if [ "$addons" = 1 ]; then
	DEPS_DIR="$DEPS_DIR" "$root/scripts/fetch-addons.sh"
	for name in ctf xatrix rogue; do
		tree="$OUT_DIR/addons/$name"
		[ "$clean" = 1 ] && rm -rf "$tree"
		link_tree "$tree" "$DEPS_DIR/addons/$name" Makefile src
		log "make $name in $tree"
		make --no-print-directory -C "$tree" -j"$jobs" YQ2_OSTYPE=Windows MINGW_CHOST="$chost" CC="$cc" \
			COMPILERVER="$ccver" "${extra[@]}"
		for v in "${variants[@]}"; do
			mkdir -p "$OUT_DIR/$v/release/$name"
			cp "$tree/release/game.dll" "$OUT_DIR/$v/release/$name/game.dll"
		done
	done
fi

for v in "${variants[@]}"; do log "built into $OUT_DIR/$v/release"; done
[ "$zip" = 1 ] || exit 0
[ "$server" = 0 ] || { log "--server: no zip (it would lack the client)"; exit 0; }

# --- the zip -----------------------------------------------------------------

version="${VERSION:-}"
if [ -z "$version" ]; then
	version="$(git -C "$root" describe --tags --always 2>/dev/null || echo unknown)"
	[ -z "$(git -C "$root" status --porcelain 2>/dev/null)" ] || version="$version-dirty"
fi
case "$version" in *[!A-Za-z0-9._+-]*|"") die "the version name may hold only letters, digits and . _ + -" ;; esac
if [ -z "${SOURCE_DATE_EPOCH:-}" ]; then
	SOURCE_DATE_EPOCH="$(git -C "$root" log -1 --format=%ct 2>/dev/null || echo 315532800)"
fi
export SOURCE_DATE_EPOCH
commit="$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)"
vnet_version="$(git -C "$root/ext/vnet" describe --tags --always 2>/dev/null || echo unknown)"

# The zip: sorted names, one time stamp (SOURCE_DATE_EPOCH, UTC), fixed permissions.
# python3 -c "$zip_py" STAGE NAME OUT EPOCH packs STAGE/NAME/ into OUT.
zip_py='
import os, sys, time, zipfile
stage, name, out, epoch = sys.argv[1], sys.argv[2], sys.argv[3], int(sys.argv[4])
stamp = time.gmtime(max(epoch, 315532800))[:6]  # a zip holds no time before 1980
paths = []
for d, dirs, files in os.walk(os.path.join(stage, name)):
    paths += [os.path.relpath(os.path.join(d, f), stage).replace(os.sep, "/") for f in files]
with zipfile.ZipFile(out, "w") as z:
    for p in sorted(paths):
        info = zipfile.ZipInfo(p, stamp)
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = 0o644 << 16
        with open(os.path.join(stage, p), "rb") as f:
            z.writestr(info, f.read(), compresslevel=9)
'

stage="$(mktemp -d "${TMPDIR:-/tmp}/yq2-windows.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
mkdir -p "$OUT_DIR/dist"
for v in "${variants[@]}"; do
	rel="$OUT_DIR/$v/release"
	suffix=""; [ "$v" = novnet ] && suffix="-novnet"
	name="yquake2-windows-$version-$arch$suffix"
	dir="$stage/$name"
	rm -rf "$dir"; mkdir -p "$dir"
	for f in quake2.exe yquake2.exe q2ded.exe ref_gl1.dll ref_gl3.dll ref_gles3.dll ref_soft.dll baseq2/game.dll; do
		[ -f "$rel/$f" ] || die "$rel/$f is missing"
		install -D -m 644 "$rel/$f" "$dir/$f"
	done
	addon_list=""
	for a in ctf xatrix rogue; do
		if [ -f "$rel/$a/game.dll" ]; then
			install -D -m 644 "$rel/$a/game.dll" "$dir/$a/game.dll"
			addon_list="$addon_list $a"
		fi
	done
	install -m 644 "$sdl_prefix/bin/SDL3.dll" "$dir/SDL3.dll"
	install -m 644 "$root/LICENSE" "$dir/LICENSE"
	install -m 644 "$sdl_prefix/LICENSE.txt" "$dir/LICENSE.SDL3.txt"
	if [ "$v" = vnet ]; then
		[ -f "$root/ext/vnet/LICENSE" ] || die "ext/vnet/LICENSE not found: git submodule update --init"
		install -m 644 "$root/ext/vnet/LICENSE" "$dir/LICENSE.vnet"
	fi
	{
		echo "Yamagi Quake II for Windows ($arch), with the browser port's networking"
		echo "Version $version (commit $commit)$([ "$v" = novnet ] && echo ", built without vnet")"
		echo
		echo "This is the game engine only. It holds no game data: put the data of your Quake II"
		echo "(baseq2/pak0.pak and the rest, or the demo's baseq2/pak0.pak) into baseq2 next to"
		echo "quake2.exe, or start the game with -datadir C:\\path\\to\\quake2."
		echo
		echo "  quake2.exe      the game (it starts yquake2.exe)"
		echo "  q2ded.exe       the dedicated server, e.g. q2ded.exe +set deathmatch 1 +map q2dm1"
		echo "  ref_*.dll       the renderers (OpenGL 1.4, OpenGL 3.2, OpenGL ES 3, software)"
		echo "  baseq2\\game.dll the game logic$([ -n "$addon_list" ] && echo "; also the addons:$addon_list")"
		echo "  SDL3.dll        SDL $SDL3_TAG (video, input, sound)"
		echo
		echo "Built without cURL (no HTTP downloads: missing maps and models come from the server, as"
		echo "in the original game) and without OpenAL (sound through SDL)."
		echo
		if [ "$v" = vnet ]; then
			echo "Online play through a vnet relay (vnet $vnet_version): set the relay's UDP address with"
			echo "  +set net_relay_udp HOST:PORT"
			echo "on the command line or in config.cfg; then \"connect room:CODE\" joins a room, and a"
			echo "server started with maxclients above 1 creates one and prints its code. Without a"
			echo "relay the game uses plain UDP as always. See doc/browser-port/playing-online.md in"
			echo "the sources."
			echo
		fi
		echo "Licences: LICENSE (GPL-2.0, this software and its sources),"
		echo "LICENSE.SDL3.txt (zlib, SDL)$([ "$v" = vnet ] && echo ", LICENSE.vnet (MIT, vnet)")."
		echo "The sources are the git commit above of the yquake2-browser repository, with the"
		echo "submodule ext/vnet$([ -n "$addon_list" ] && echo " and the addons' sources at the commits scripts/fetch-addons.sh pins")."
	} | sed 's/$/\r/' > "$dir/README.txt"
	# no game data, by name or by content (PACK, ZIP headers)
	while IFS= read -r -d '' f; do
		case "${f,,}" in *.pak|*.pkz) die "${f#"$dir"/} looks like game data: refusing to pack it" ;; esac
		case "$(head -c 4 "$f" | od -An -tx1 | tr -d ' \n')" in
			5041434b|504b0304|504b0506) die "${f#"$dir"/} has the header of a pak or a zip: refusing to pack it" ;;
		esac
	done < <(find "$dir" -type f -print0)
	(cd "$dir" && find . -type f ! -name SHA256SUMS -printf '%P\n' | LC_ALL=C sort | xargs -d '\n' sha256sum) |
		sed 's/$/\r/' > "$dir/SHA256SUMS"
	zipfile="$OUT_DIR/dist/$name.zip"
	python3 -I -c "$zip_py" "$stage" "$name" "$zipfile.tmp" "$SOURCE_DATE_EPOCH"
	mv "$zipfile.tmp" "$zipfile"
	(cd "$OUT_DIR/dist" && sha256sum "$name.zip" > "$name.zip.sha256")
	log "packed $zipfile"
done
