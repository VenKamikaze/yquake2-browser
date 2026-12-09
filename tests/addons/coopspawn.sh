#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Unit check of the co-op fallback in SelectSpawnPoint of the xatrix and
# rogue addons (the browser port's patches/addons/*-coop-spawn.patch): the
# function is cut out of the fetched sources (scripts/fetch-addons.sh), built
# with the addon's own headers and run against a made-up map (see
# coopspawn.c). ctf has no such code. Needs a C compiler; no game data.
#
#   tests/addons/coopspawn.sh [xatrix] [rogue]
#   COOPSPAWN_PRISTINE=1 tests/addons/coopspawn.sh   # the unpatched file: fails
set -euo pipefail
case "${1:-}" in -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;; esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
names=("$@")
[ "${#names[@]}" -gt 0 ] || names=(xatrix rogue)
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
rc=0

for n in "${names[@]}"; do
	src="$DEPS_DIR/addons/$n/src"
	[ -f "$src/player/client.c" ] || { echo "coopspawn: $n: no sources (scripts/fetch-addons.sh)" >&2; exit 2; }
	if [ "${COOPSPAWN_PRISTINE:-0}" = 1 ]; then
		git -C "$DEPS_DIR/addons/$n" show HEAD:src/player/client.c > "$tmp/client.c"
	else
		cp "$src/player/client.c" "$tmp/client.c"
	fi
	{ echo void; sed -n '/^SelectSpawnPoint(/,/^}/p' "$tmp/client.c"; } > "$tmp/$n-spawn.inc"
	# rogue's G_Find takes a plain char *
	if grep -q 'G_Find(edict_t \*from, int fieldofs, const char' "$src/header/local.h"; then
		matchtype="const char *"
	else
		matchtype="char *"
	fi
	xship=()
	grep -q '"xship"' "$tmp/client.c" && xship=(-DHAVE_XSHIP)
	cc -std=gnu11 "${xship[@]}" -DG_FIND_MATCH_TYPE="$matchtype" -Wall -Wno-unused-function -fno-strict-aliasing -fwrapv \
		-DSPAWN_FN_FILE="\"$tmp/$n-spawn.inc\"" -I"$src" \
		-o "$tmp/$n-test" "$root/tests/addons/coopspawn.c" "$src/shared/shared.c" -lm
	echo "== $n"
	"$tmp/$n-test" || rc=1
done
exit $rc
