#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Packs the browser build into a tarball of the static site, ready to be unpacked into a web server's directory
# (doc/browser-port/deploy.md):
#
#   scripts/package-release.sh                       # build/dist/yquake2-browser-VERSION.tar.gz (+ .sha256)
#   scripts/package-release.sh --out DIR             # another output directory
#   scripts/package-release.sh --version NAME        # the name in the file and directory names
#   scripts/package-release.sh --build-dir DIR       # another build (default build-web/release, WASM_DIR too)
#   scripts/package-release.sh --with-demo           # also put the Quake II demo archive and its licence in
#                                                    # (scripts/fetch-demo-for-deploy.sh: downloads, checks)
#   scripts/package-release.sh --demo-exe FILE       # the same from an already downloaded q2-314-demo-x86.exe
#
# Needs scripts/build-wasm.sh first. The tarball holds one directory, yquake2-browser-VERSION/, with the files the site
# serves and nothing else:
#
#   index.html page.css page.js lobby.js data.js dataui.js gamedata.js mods.js ticker.js   the page (from web/)
#   config.js                                          the template: relay '' (no online play), testMode false;
#                                                      the deployed copy is edited (deploy.md, section 3)
#   quake2.js quake2.wasm                              the engine
#   baseq2/game.wasm  [ctf|xatrix|rogue]/game.wasm     the game modules (only the ones the build has)
#   LICENSE  MANIFEST.txt  SHA256SUMS                  the licence, what this is and the checksum of every file
#   q2-314-demo-x86.exe  license.txt                   only with --with-demo / --demo-exe
#
# Game data is never in it, except the unmodified demo archive on request (id Software's demo licence allows free
# electronic redistribution that way, with the licence attached). The package is reproducible: files sorted, owner
# root, every time stamp SOURCE_DATE_EPOCH (default: the time of the git commit; 1 outside git), no gzip name or time,
# so the same build gives the same bytes. VERSION defaults to the output of `git describe --tags --always`, with
# "-dirty" added when the working tree differs from the commit.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
build="${WASM_DIR:-$root/build-web/release}"
out="$root/build/dist"
version=""
with_demo=0
demo_args=()
while [ $# -gt 0 ]; do
	case "$1" in
		--out) out="${2:?--out needs a directory}"; case "$out" in /*) ;; *) out="$PWD/$out" ;; esac; shift 2 ;;
		--version) version="${2:?--version needs a name}"; shift 2 ;;
		--build-dir) build="${2:?--build-dir needs a directory}"; case "$build" in /*) ;; *) build="$PWD/$build" ;; esac; shift 2 ;;
		--with-demo) with_demo=1; shift ;;
		--demo-exe) with_demo=1; demo_args=(--demo-exe "${2:?--demo-exe needs a file}"); shift 2 ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "package-release.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
done

die() { echo "package-release.sh: $*" >&2; exit 1; }
for tool in tar gzip sha256sum find sort install; do command -v "$tool" >/dev/null || die "$tool not found"; done
tar --version 2>/dev/null | grep -q 'GNU tar' || die "GNU tar is needed (--sort, --mtime, --owner)"

[ -f "$build/quake2.wasm" ] && [ -f "$build/quake2.js" ] || die "$build/quake2.{js,wasm} not found: run scripts/build-wasm.sh"
[ -f "$build/baseq2/game.wasm" ] || die "$build/baseq2/game.wasm not found: run scripts/build-wasm.sh"

commit="unknown"
if git -C "$root" rev-parse --git-dir >/dev/null 2>&1; then
	commit="$(git -C "$root" rev-parse HEAD 2>/dev/null || echo unknown)"
	if [ -z "$version" ]; then
		version="$(git -C "$root" describe --tags --always 2>/dev/null || echo "${commit:0:12}")"
		git -C "$root" diff --quiet HEAD -- 2>/dev/null || version="$version-dirty"
	fi
fi
version="${version:-unknown}"
case "$version" in *[!A-Za-z0-9._+-]*|"") die "the version name may hold only letters, digits and . _ + -" ;; esac
if [ -z "${SOURCE_DATE_EPOCH:-}" ]; then
	SOURCE_DATE_EPOCH="$(git -C "$root" log -1 --format=%ct 2>/dev/null || echo 1)"
fi
export SOURCE_DATE_EPOCH

name="yquake2-browser-$version"
stage="$(mktemp -d "${TMPDIR:-/tmp}/yq2-package.XXXXXX")"
trap 'rm -rf "$stage"' EXIT
site="$stage/$name"
mkdir -p "$site"

# the page: every file of web/ (scripts/build-wasm.sh copies the same ones)
for f in "$root"/web/*; do
	[ -f "$f" ] || continue
	install -m 644 "$f" "$site/$(basename "$f")"
done
for f in index.html page.js config.js; do [ -f "$site/$f" ] || die "web/$f is missing"; done
# the template must not name a relay: a deployment sets its own (deploy.md)
grep -Eq "^[[:space:]]*relay:[[:space:]]*''" "$site/config.js" || die "web/config.js must ship with relay: '' (no relay is ever built in)"
grep -Eq "testMode:[[:space:]]*false" "$site/config.js" || die "web/config.js must ship with testMode: false"

# the build's copies of the page files must be the ones in web/ (a stale build would pack old script code)
for f in "$site"/*; do
	b="$(basename "$f")"
	[ -f "$build/$b" ] && ! cmp -s "$f" "$build/$b" && die "$build/$b differs from web/$b: run scripts/build-wasm.sh again"
done

install -m 644 "$build/quake2.js" "$build/quake2.wasm" "$site/"
for d in baseq2 ctf xatrix rogue; do
	if [ -f "$build/$d/game.wasm" ]; then
		install -d -m 755 "$site/$d"
		install -m 644 "$build/$d/game.wasm" "$site/$d/game.wasm"
	fi
done
install -m 644 "$root/LICENSE" "$site/LICENSE"

if [ "$with_demo" = 1 ]; then
	"$root/scripts/fetch-demo-for-deploy.sh" "${demo_args[@]}" "$site" >&2
	chmod 644 "$site"/q2-314-demo-x86.exe "$site"/license.txt
fi

# no game data may slip in by any other way
bad="$(find "$site" -type f \( -iname '*.pak' -o -iname '*.pkz' -o -iname '*.pk3' -o -iname '*.wad' -o -iname '*.bsp' \) -print)"
[ -z "$bad" ] || die "game data in the package: $bad"

# checksums, then the manifest (which is listed in SHA256SUMS too: it holds no checksum of itself)
{
	echo "Yamagi Quake II, browser port: static site, version $version"
	echo "source: commit $commit"
	echo "built by: scripts/build-wasm.sh (Emscripten, CMake)"
	if [ "$with_demo" = 1 ]; then
		echo "game data: the unmodified id Software demo archive q2-314-demo-x86.exe and its license.txt (nothing else)"
	else
		echo "game data: none (see doc/browser-port/deploy.md, data hosting)"
	fi
	echo "config.js: template with relay '' and testMode false; deploy.md says what to set"
	echo
	echo "files (bytes, path); SHA256SUMS has the checksums:"
	( cd "$site" && find . -type f ! -name MANIFEST.txt ! -name SHA256SUMS | LC_ALL=C sort | sed 's#^\./##' |
		while IFS= read -r f; do printf '%10d  %s\n' "$(wc -c < "$f")" "$f"; done )
} > "$site/MANIFEST.txt"
chmod 644 "$site/MANIFEST.txt"
( cd "$site" && find . -type f ! -name SHA256SUMS | LC_ALL=C sort | sed 's#^\./##' | xargs -d '\n' sha256sum > SHA256SUMS )
chmod 644 "$site/SHA256SUMS"
find "$site" -type d -exec chmod 755 {} +

mkdir -p "$out"
tarball="$out/$name.tar.gz"
( cd "$stage" && find "$name" | LC_ALL=C sort | tar --no-recursion --owner=0 --group=0 --numeric-owner \
	--mtime="@$SOURCE_DATE_EPOCH" --format=gnu -cf - -T - ) | gzip -9n > "$tarball.tmp"
mv "$tarball.tmp" "$tarball"
( cd "$out" && sha256sum "$name.tar.gz" > "$name.tar.gz.sha256" )
echo "package-release.sh: $(wc -l < "$site/SHA256SUMS") files, $(wc -c < "$tarball") bytes" >&2
echo "$tarball"
