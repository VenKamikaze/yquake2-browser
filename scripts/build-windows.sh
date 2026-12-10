#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Cross-compiles the native Windows version on Linux with MinGW-w64, through
# the GNU Makefile as upstream builds it with MinGW, and packs it into a zip
# with its source tarball next to it:
#
#   scripts/build-windows.sh               # WITH_VNET=yes: quake2.exe, yquake2.exe, q2ded.exe,
#                                          # the renderers, baseq2/game.dll, the zip and the source
#   scripts/build-windows.sh --no-vnet     # the same with WITH_VNET=no
#   scripts/build-windows.sh --both        # both of them
#   scripts/build-windows.sh --server      # only q2ded.exe and baseq2/game.dll (no SDL is built)
#   scripts/build-windows.sh --addons      # also ctf, xatrix and rogue (scripts/fetch-addons.sh),
#                                          # each with its own Makefile, into <name>/game.dll
#   scripts/build-windows.sh --no-zip      # build only
#   scripts/build-windows.sh --dev         # allow a zip from a working tree with uncommitted changes
#                                          # (named and marked "dev")
#   scripts/build-windows.sh --clean       # remove the build trees first (not the dependencies)
#   scripts/build-windows.sh -- VAR=value  # more make arguments after --
#
# Needs the MinGW-w64 cross compiler (Debian/Ubuntu: apt-get install mingw-w64; Arch: pacman -S
# mingw-w64-gcc), cmake (SDL's build), pkg-config, git, make, tar, gzip and python3 (the zip).
#
# Dependencies, all under $DEPS_DIR (default <repo>/build-deps, git-ignored), never in the sources:
#   SDL 3 at the tag SDL3_TAG below (the same as scripts/setup-emsdk.sh), whose commit must be
#   SDL3_COMMIT: an existing checkout in $SDL3_DIR (default $DEPS_DIR/SDL3, shared with
#   setup-emsdk.sh) or a git clone there; built with SDL's own MinGW toolchain file into
#   $DEPS_DIR/windows/sdl3-<host> (SDL3.dll and its import library), once.
#   The addons (--addons): scripts/fetch-addons.sh, into $DEPS_DIR/addons.
#   cURL and OpenAL are not used: the build has WITH_CURL=no (no HTTP downloads; files come from
#   the server as in stock Quake II) and WITH_OPENAL=no (sound through SDL).
# Offline: when SDL or the addons are missing and cannot be fetched, the script prints "SKIPPED ..."
# and exits 77 (scripts/test-all.sh shows a skip); a failed build is a failure (another status).
#
# Output, under $OUT_DIR (default <repo>/build-windows/<host>, git-ignored), so a Linux build in
# release/ is never touched and 32 and 64 bit never share objects:
#   vnet/release/ or novnet/release/   what make built, with SDL3.dll (a tree of links to Makefile,
#                                      src, ext and stuff, so make's build/ and release/ are its own)
#   addons/<name>/                     the addons' trees (shared by both: game.dll has no vnet)
#   dist/yquake2-windows-VERSION-ARCH[-novnet].zip (+ .sha256)
#   dist/yquake2-windows-VERSION-src.tar.gz (+ .sha256)
#
# The zip holds one directory with the programs, SDL3.dll, LICENSE (GPL-2.0, this software),
# LICENSE.SDL3.txt (zlib), LICENSE.vnet (MIT, only when vnet is linked), README.txt and SHA256SUMS;
# the addons' game.dll only when --addons was given in this run. No game data: a file with a pak's
# or a zip's header, or named *.pak/*.pkz, stops the script.
# The source tarball is the corresponding source the GPL asks for: `git archive HEAD` of this
# repository, ext/vnet's sources (the submodule's commit), and with --addons the addons' patched
# trees (addons/<name>/). README.txt names it, and SOURCE_URL (empty by default) when set: where it
# is published. A working tree with uncommitted changes (here or in ext/vnet) is refused unless
# --dev is given; a --dev build is "VERSION-dev" in the names and says so in README.txt, and its
# source tarball holds the working tree's files (tracked and untracked, not ignored) instead.
# VERSION and the entries' time stamps follow scripts/package-release.sh (git describe,
# SOURCE_DATE_EPOCH); the programs carry their link time, so two builds give different zips.
#
# Environment: MINGW_CHOST (default x86_64-w64-mingw32; i686-w64-mingw32 for 32 bit), JOBS
# (default nproc), DEPS_DIR, SDL3_DIR, OUT_DIR, VERSION (in the names), SOURCE_URL. The programs
# need only Windows' own DLLs and SDL3.dll (libgcc is linked statically, and the compiler's win32
# thread model needs no libwinpthread).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SDL3_TAG="release-3.4.2"	# as scripts/setup-emsdk.sh
SDL3_COMMIT="683181b47cfabd293e3ea409f838915b8297a4fd"	# what the tag names
chost="${MINGW_CHOST:-x86_64-w64-mingw32}"
DEPS_DIR="$(realpath -m "${DEPS_DIR:-$root/build-deps}")"
SDL3_DIR="$(realpath -m "${SDL3_DIR:-$DEPS_DIR/SDL3}")"
OUT_DIR="$(realpath -m "${OUT_DIR:-$root/build-windows/$chost}")"
SOURCE_URL="${SOURCE_URL:-}"
jobs="${JOBS:-$(nproc)}"

variants=(vnet)
server=0
addons=0
zip=1
clean=0
dev=0
extra=()
while [ $# -gt 0 ]; do
	case "$1" in
		--no-vnet) variants=(novnet); shift ;;
		--both) variants=(vnet novnet); shift ;;
		--server) server=1; shift ;;
		--addons) addons=1; shift ;;
		--no-zip) zip=0; shift ;;
		--dev) dev=1; shift ;;
		--clean) clean=1; shift ;;
		--) shift; extra=("$@"); break ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "build-windows.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
done

log() { echo "build-windows.sh: $*"; }
die() { echo "build-windows.sh: $*" >&2; exit 1; }
skip() { echo "SKIPPED build-windows.sh: $*"; exit 77; }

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
for tool in git make tar gzip python3; do command -v "$tool" >/dev/null || die "$tool not found"; done

# GCC's -dumpversion is "13-win32" for Debian's MinGW-w64; the addons' Makefiles (upstream's, not
# changed here) compare it as a number, so they get the number (the engine's Makefile drops the suffix).
ccver="$("$cc" -dumpversion)"; ccver="${ccver%%-*}"

# --- the version (before the build: a dirty tree is refused before any work) -------------------

dirty=0
if [ "$zip" = 1 ] && [ "$server" = 0 ]; then
	[ -z "$(git -C "$root" status --porcelain 2>/dev/null)" ] || dirty=1
	if [ -e "$root/ext/vnet/.git" ] && [ -n "$(git -C "$root/ext/vnet" status --porcelain 2>/dev/null)" ]; then
		dirty=1
	fi
	if [ "$dirty" = 1 ] && [ "$dev" = 0 ]; then
		die "the working tree has uncommitted changes, so no source tarball would match the zip: commit them, or pass --dev (or --no-zip)"
	fi
	version="${VERSION:-$(git -C "$root" describe --tags --always 2>/dev/null || echo unknown)}"
	[ "$dev" = 0 ] || version="$version-dev"
	case "$version" in *[!A-Za-z0-9._+-]*|"") die "the version name may hold only letters, digits and . _ + -" ;; esac
fi

# --- SDL 3 -------------------------------------------------------------------

sdl_prefix="$DEPS_DIR/windows/sdl3-$chost"
sdl_stamp="$sdl_prefix/.built-from-$SDL3_COMMIT"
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
			https://github.com/libsdl-org/SDL.git "$SDL3_DIR" ||
			{ rm -rf "$SDL3_DIR"; skip "SDL $SDL3_TAG is not in $SDL3_DIR and could not be cloned (offline?)"; }
	fi
	have="$(git -C "$SDL3_DIR" rev-parse HEAD 2>/dev/null || true)"
	[ "$have" = "$SDL3_COMMIT" ] ||
		die "$SDL3_DIR is at ${have:-no commit}, not $SDL3_COMMIT, which $SDL3_TAG should be: remove it, or check the tag"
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

# --- the addons' sources (before the build: offline is a skip, not half a build) ---------------

if [ "$addons" = 1 ]; then
	DEPS_DIR="$DEPS_DIR" "$root/scripts/fetch-addons.sh" ||
		skip "the addons' sources could not be fetched into $DEPS_DIR/addons (offline?)"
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

# --- the source tarball and the zips -----------------------------------------

if [ -z "${SOURCE_DATE_EPOCH:-}" ]; then
	SOURCE_DATE_EPOCH="$(git -C "$root" log -1 --format=%ct 2>/dev/null || echo 315532800)"
fi
export SOURCE_DATE_EPOCH
commit="$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)"
vnet_commit="$(git -C "$root/ext/vnet" rev-parse HEAD 2>/dev/null || echo unknown)"
vnet_version="$(git -C "$root/ext/vnet" describe --tags --always 2>/dev/null || echo unknown)"
[ -f "$root/ext/vnet/LICENSE" ] || die "ext/vnet/LICENSE not found: git submodule update --init"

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

# work_files GITDIR DEST: copy a checkout's working-tree files (tracked and untracked, not ignored;
# files and links only: a submodule is a directory and is copied on its own) into DEST
work_files() {
	mkdir -p "$2"
	(cd "$1" && git ls-files -co --exclude-standard -z |
		while IFS= read -r -d '' f; do
			{ [ -f "$f" ] || [ -L "$f" ]; } && [ ! -d "$f" ] && printf '%s\0' "$f"
		done | xargs -0 -r cp --parents -P -t "$2")
}
# tree_files GITDIR DEST: `git archive HEAD` for a release, the working tree's files for --dev
tree_files() {
	if [ "$dev" = 0 ]; then
		mkdir -p "$2"
		git -C "$1" archive --format=tar HEAD | tar -x -C "$2"
	else
		work_files "$1" "$2"
	fi
}

src_name="yquake2-windows-$version-src"
src_dir="$stage/$src_name"
log "source tarball $src_name.tar.gz"
tree_files "$root" "$src_dir"
rm -rf "$src_dir/ext/vnet"
tree_files "$root/ext/vnet" "$src_dir/ext/vnet"
addon_list=""
if [ "$addons" = 1 ]; then
	for a in ctf xatrix rogue; do
		# the patched trees, as built (patches/addons/ is in the tarball too)
		work_files "$DEPS_DIR/addons/$a" "$src_dir/addons/$a"
		addon_list="$addon_list $a"
	done
	{
		echo "The addons' sources as built: scripts/fetch-addons.sh's pinned commits with patches/addons/"
		echo "applied, from github.com/yquake2/{ctf,xatrix,rogue}. Each builds with its own Makefile."
	} > "$src_dir/addons/README.txt"
fi
src_tar="$OUT_DIR/dist/$src_name.tar.gz"
(cd "$stage" && find "$src_name" -print0 | LC_ALL=C sort -z |
	tar --no-recursion --null -T - --mtime="@$SOURCE_DATE_EPOCH" --owner=0 --group=0 --numeric-owner \
		--format=gnu -cf -) | gzip -9n > "$src_tar.tmp"
mv "$src_tar.tmp" "$src_tar"
(cd "$OUT_DIR/dist" && sha256sum "$src_name.tar.gz" > "$src_name.tar.gz.sha256")
log "packed $src_tar"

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
	for a in $addon_list; do
		install -D -m 644 "$rel/$a/game.dll" "$dir/$a/game.dll"
	done
	install -m 644 "$sdl_prefix/bin/SDL3.dll" "$dir/SDL3.dll"
	install -m 644 "$root/LICENSE" "$dir/LICENSE"
	install -m 644 "$sdl_prefix/LICENSE.txt" "$dir/LICENSE.SDL3.txt"
	[ "$v" = novnet ] || install -m 644 "$root/ext/vnet/LICENSE" "$dir/LICENSE.vnet"
	{
		echo "Yamagi Quake II for Windows ($arch), with the browser port's networking"
		echo "Version $version (commit $commit)$([ "$v" = novnet ] && echo ", built without vnet")"
		if [ "$dev" = 1 ]; then
			echo
			echo "DEVELOPMENT BUILD: made with --dev$([ "$dirty" = 1 ] && echo " from a working tree with uncommitted changes")."
			echo "It is not a release; its source tarball holds that working tree's files."
		fi
		echo
		echo "This is the game engine only. It holds no game data: put the data of your Quake II"
		echo "(baseq2/pak0.pak and the rest, or the demo's baseq2/pak0.pak) into baseq2 next to"
		echo "quake2.exe, or start the game with -datadir C:\\path\\to\\quake2."
		echo
		echo "  quake2.exe      the game (it starts yquake2.exe)"
		echo "  q2ded.exe       the dedicated server, e.g. q2ded.exe +set deathmatch 1 +map q2dm1"
		echo "  ref_*.dll       the renderers (OpenGL 1.4, OpenGL 3.2, OpenGL ES 3, software)"
		echo "  baseq2\\game.dll the game logic"
		for a in $addon_list; do
			printf '  %-15s %s\n' "$a\\game.dll" "the $a addon's game logic (its data is not included)"
		done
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
		echo "Licences: LICENSE (GPL-2.0, this software), LICENSE.SDL3.txt (zlib, SDL)$([ "$v" = vnet ] && echo ",")"
		[ "$v" = novnet ] || echo "LICENSE.vnet (MIT, vnet)."
		echo
		echo "Source: the complete corresponding source of these programs is $src_name.tar.gz,"
		if [ "$dirty" = 1 ]; then
			echo "published next to this zip: this repository's working tree (commit $commit with"
			echo "uncommitted changes),"
		else
			echo "published next to this zip: this repository at commit $commit,"
		fi
		echo "ext/vnet at commit $vnet_commit$([ -n "$addon_list" ] && echo ", and the addons'")"
		[ -z "$addon_list" ] || echo "patched sources (addons/)."
		[ -z "$SOURCE_URL" ] || echo "It is available at: $SOURCE_URL"
		echo "SDL's source is the tag $SDL3_TAG of SDL (commit $SDL3_COMMIT)."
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
