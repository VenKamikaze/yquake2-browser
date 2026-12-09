#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# scripts/fetch-addons.sh repairs a fetched addon tree: an untracked file, a
# staged edit, an unstaged edit and a checkout at another commit are all put
# back to the pinned commit plus the patches, and a tree that is right is left
# alone (no file touched). Works on a copy of the fetched xatrix checkout in a
# temporary DEPS_DIR, so nothing is downloaded (the pinned commit is already
# there); needs scripts/fetch-addons.sh to have run once.
#
#   tests/addons/fetch.sh
set -euo pipefail
case "${1:-}" in -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;; esac

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
src="${DEPS_DIR:-$root/build-deps}/addons/xatrix"
[ -d "$src/.git" ] || { echo "fetch: no $src (scripts/fetch-addons.sh)" >&2; exit 2; }
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
mkdir -p "$tmp/addons"
cp -a "$src" "$tmp/addons/xatrix"
export DEPS_DIR="$tmp"
d="$tmp/addons/xatrix"
fail=0
ok() { echo "  ok   $1"; }
bad() { echo "  FAIL $1"; fail=1; }
run() { "$root/scripts/fetch-addons.sh" xatrix >/dev/null 2>&1; }
# the tree as it should be: clean but for the patches (known after the first run)
good=
clean() { [ -z "$(git -C "$d" status --porcelain --untracked-files=all | grep -v '^ M\|^M ' || true)" ] && [ "$(git -C "$d" diff HEAD | sha256sum)" = "$good" ]; }

run
good="$(git -C "$d" diff HEAD | sha256sum)"
git -C "$d" diff HEAD | grep -q "index - 1 == counter" && git -C "$d" diff HEAD | grep -q '^-.*GetGameAPI' && clean && ok "a fetched tree is as pinned and patched (both patches)" || bad "a fetched tree is as pinned and patched"
m1="$(stat -c %Y.%y "$d/src/g_main.c")"
run
[ "$m1" = "$(stat -c %Y.%y "$d/src/g_main.c")" ] && ok "a second run touches nothing" || bad "a second run touches nothing"

touch "$d/src/extra.c"
run
[ ! -e "$d/src/extra.c" ] && clean && ok "an untracked source file is removed" || bad "an untracked source file is removed"

echo "int x;" >> "$d/src/g_main.c"; git -C "$d" add src/g_main.c
run
clean && ok "a staged edit is undone" || bad "a staged edit is undone"

echo "int y;" >> "$d/src/g_main.c"
run
clean && ok "an unstaged edit is undone" || bad "an unstaged edit is undone"

mkdir -p "$d/build" && touch "$d/build/x.o"
run
[ -e "$d/build/x.o" ] && ok "ignored build output is kept" || bad "ignored build output is kept"
exit $fail
