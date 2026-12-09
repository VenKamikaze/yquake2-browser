#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Downloads the Quake II demo (id Software, 3.14) and verifies it, keeps the
# archive and extracts the data the tests need into testdata/:
#
#   testdata/q2-314-demo-x86.exe       the archive, unmodified (C7 serves it)
#   testdata/baseq2/pak0.pak
#   testdata/baseq2/players/...
#   testdata/license.txt
#
# The data is under id Software's demo licence (license.txt): free
# electronic redistribution for non-commercial use only, with the licence
# attached. testdata/ is git-ignored; never commit game data.
#
#   scripts/fetch-test-data.sh
#   scripts/fetch-test-data.sh --dest DIR
#   scripts/fetch-test-data.sh --demo-exe FILE   # (or DEMO_EXE=FILE) use an already downloaded
#                                                # q2-314-demo-x86.exe (checked)
#   scripts/fetch-test-data.sh --archive-only --dest DIR   # only the archive and license.txt, no
#                                                # extracted pak (scripts/fetch-demo-for-deploy.sh)
#
# A second run with valid files present downloads nothing. Every file is
# checked (MD5 and size, the archive's SHA-256 too); on a mismatch the script exits non-zero and leaves
# no unverified file at the destination. The pins are those of
# doc/browser-port/PLAN.md ("Repos and pins").
set -euo pipefail

DEMO_URL="https://deponie.yamagi.org/quake2/idstuff/q2-314-demo-x86.exe"
DEMO_NAME="q2-314-demo-x86.exe"
DEMO_SIZE=39015499
DEMO_MD5="4d1cd4618e80a38db59304132ea0856c"
DEMO_SHA256="7ace5a43983f10d6bdc9d9b6e17a1032ba6223118d389bd170df89b945a04a1e"   # web/config.js names it too
PAK0_MD5="27d77240466ec4f3253256832b54db8a"

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
dest="$root/testdata"
demo_exe="${DEMO_EXE:-}"
archive_only=0

while [ $# -gt 0 ]; do
	case "$1" in
		--dest) dest="${2:?--dest needs a directory}"; shift 2 ;;
		--archive-only) archive_only=1; shift ;;
		--demo-exe) demo_exe="${2:?--demo-exe needs a file}"; shift 2 ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "fetch-test-data.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
done

log()
{
	echo "fetch-test-data.sh: $*"
}

md5_of()
{
	md5sum "$1" | cut -d ' ' -f 1
}

exe_ok()
{
	[ -f "$1" ] && [ "$(stat -c %s "$1")" = "$DEMO_SIZE" ] && [ "$(md5_of "$1")" = "$DEMO_MD5" ] &&
		[ "$(sha256sum "$1" | cut -d ' ' -f 1)" = "$DEMO_SHA256" ]
}

mkdir -p "$dest"
dest="$(cd "$dest" && pwd)"
exe="$dest/$DEMO_NAME"

if [ "$archive_only" = 1 ] && exe_ok "$exe" && [ -f "$dest/license.txt" ]; then
	log "demo archive and licence already in $dest"
	exit 0
fi

if [ "$archive_only" = 0 ] && exe_ok "$exe" && [ -f "$dest/baseq2/pak0.pak" ] && [ "$(md5_of "$dest/baseq2/pak0.pak")" = "$PAK0_MD5" ] &&
   [ -d "$dest/baseq2/players" ] && [ -f "$dest/license.txt" ]; then
	log "demo data already in $dest"
	exit 0
fi

tmp="$(mktemp -d "$dest/.fetch.XXXXXX")"
trap 'rm -rf "$tmp"' EXIT

if exe_ok "$exe"; then
	log "$exe is already there"
elif [ -n "$demo_exe" ]; then
	exe_ok "$demo_exe" || { log "$demo_exe is missing or not the demo archive (size or MD5)"; exit 1; }
	cp "$demo_exe" "$tmp/$DEMO_NAME"
	mv "$tmp/$DEMO_NAME" "$exe"
else
	log "downloading $DEMO_URL"
	curl -fL --retry 3 -o "$tmp/$DEMO_NAME" "$DEMO_URL"
	exe_ok "$tmp/$DEMO_NAME" || { log "the download is not the demo archive (size or MD5 mismatch)"; exit 1; }
	mv "$tmp/$DEMO_NAME" "$exe"
fi

if [ "$archive_only" = 1 ]; then
	unzip -q -o "$exe" 'license.txt' -d "$tmp/x"
	mv "$tmp/x/license.txt" "$dest/license.txt"
	log "demo archive and licence in $dest"
	exit 0
fi

# The .exe is a self-extracting ZIP archive.
unzip -q "$exe" 'Install/Data/baseq2/pak0.pak' 'Install/Data/baseq2/players/*' 'license.txt' -d "$tmp/x"

if [ "$(md5_of "$tmp/x/Install/Data/baseq2/pak0.pak")" != "$PAK0_MD5" ]; then
	log "pak0.pak: MD5 mismatch (expected $PAK0_MD5)"
	exit 1
fi

rm -rf "$dest/baseq2" "$dest/license.txt"
mv "$tmp/x/Install/Data/baseq2" "$dest/baseq2"
mv "$tmp/x/license.txt" "$dest/license.txt"

log "demo data in $dest"
