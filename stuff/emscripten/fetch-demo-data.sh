#!/usr/bin/env bash
#
# Downloads the Quake II demo (id Software, 3.14) and extracts the data the
# tests need into $DEPS_DIR/q2demo:
#
#   q2demo/baseq2/pak0.pak
#   q2demo/baseq2/players/
#   q2demo/license.txt
#
# The data is under id Software's demo licence (license.txt): free
# electronic redistribution for non-commercial use only, with the licence
# attached. Never commit it to this repository.
#
#   stuff/emscripten/fetch-demo-data.sh
#
# Environment:
#   DEPS_DIR   as for setup.sh (default: <repo>/build-deps)
#   DEMO_EXE   use this already downloaded q2-314-demo-x86.exe instead of
#              downloading it (it is checked all the same)

set -euo pipefail

DEMO_URL="https://deponie.yamagi.org/quake2/idstuff/q2-314-demo-x86.exe"
DEMO_MD5="4d1cd4618e80a38db59304132ea0856c"
PAK0_MD5="27d77240466ec4f3253256832b54db8a"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
out="$DEPS_DIR/q2demo"

log()
{
	echo "fetch-demo-data.sh: $*"
}

md5_of()
{
	md5sum "$1" | cut -d ' ' -f 1
}

if [ -f "$out/baseq2/pak0.pak" ] && [ "$(md5_of "$out/baseq2/pak0.pak")" = "$PAK0_MD5" ] &&
   [ -d "$out/baseq2/players" ] && [ -f "$out/license.txt" ]; then
	log "demo data already in $out"
	exit 0
fi

mkdir -p "$DEPS_DIR"
exe="${DEMO_EXE:-$DEPS_DIR/q2-314-demo-x86.exe}"

if [ ! -f "$exe" ] || [ "$(md5_of "$exe")" != "$DEMO_MD5" ]; then
	if [ -n "${DEMO_EXE:-}" ]; then
		log "$DEMO_EXE is missing or has the wrong MD5"
		exit 1
	fi
	log "downloading $DEMO_URL"
	curl -fL --retry 3 -o "$exe.part" "$DEMO_URL"
	mv "$exe.part" "$exe"
fi

if [ "$(md5_of "$exe")" != "$DEMO_MD5" ]; then
	log "$exe: MD5 mismatch (expected $DEMO_MD5)"
	exit 1
fi

# The .exe is a self-extracting ZIP archive.
tmp="$(mktemp -d "$DEPS_DIR/q2demo.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

unzip -q "$exe" 'Install/Data/baseq2/pak0.pak' 'Install/Data/baseq2/players/*' 'license.txt' -d "$tmp"

if [ "$(md5_of "$tmp/Install/Data/baseq2/pak0.pak")" != "$PAK0_MD5" ]; then
	log "pak0.pak: MD5 mismatch (expected $PAK0_MD5)"
	exit 1
fi

rm -rf "$out"
mkdir -p "$out"
mv "$tmp/Install/Data/baseq2" "$out/baseq2"
mv "$tmp/license.txt" "$out/license.txt"

log "demo data extracted to $out"
