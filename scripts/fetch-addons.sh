#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Fetches the official Yamagi addon game sources, with git only, at pinned
# commits, into $DEPS_DIR/addons/<name>, and applies the browser port's
# patches (patches/addons/<name>-*.patch) to them:
#
#   ctf      yquake2/ctf      CTF_1_13      a0d8b16730769464ec121de628304db0073886c0
#   xatrix   yquake2/xatrix   XATRIX_2_17   d368a5ebd8faf154e2403436ecf3a87c28f7ace3
#   rogue    yquake2/rogue    ROGUE_2_16    9ebe99cc16219f7652f98c153c66d0f94d8b1483
#
# All three are GPL-2.0 ("version 2 of the License", their LICENSE files;
# the sources say "or any later version"), like the engine. They are fetched,
# never committed: build-deps/ is git-ignored.
#
#   scripts/fetch-addons.sh            # all three
#   scripts/fetch-addons.sh ctf rogue  # some
#
# Environment:
#   DEPS_DIR        where everything goes (default: <repo>/build-deps)
#   ADDONS_GIT_URL  base URL of the repositories (default:
#                   https://github.com/yquake2), for a mirror
#
# Idempotent: a checkout already at the pinned commit with the patches
# applied is left alone (so a build is not redone); anything else (another
# commit, a hand edit, a patch out of date) is reset to the pinned commit
# and patched again (untracked files are removed too, ignored build output is
# kept). GitHub's archive downloads are never used.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DEPS_DIR="${DEPS_DIR:-$root/build-deps}"
ADDONS_GIT_URL="${ADDONS_GIT_URL:-https://github.com/yquake2}"

# name tag commit (the tags are lightweight: the tag's object is the commit)
ADDONS=(
	"ctf CTF_1_13 a0d8b16730769464ec121de628304db0073886c0"
	"xatrix XATRIX_2_17 d368a5ebd8faf154e2403436ecf3a87c28f7ace3"
	"rogue ROGUE_2_16 9ebe99cc16219f7652f98c153c66d0f94d8b1483"
)

case "${1:-}" in
	-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
esac

wanted=("$@")
for w in "${wanted[@]}"; do
	ok=0
	for a in "${ADDONS[@]}"; do [ "${a%% *}" = "$w" ] && ok=1; done
	if [ "$ok" = 0 ]; then
		echo "fetch-addons.sh: unknown addon $w (ctf, xatrix, rogue)" >&2
		exit 2
	fi
done

fetch_one() {
	local name="$1" tag="$2" sha="$3"
	local dir="$DEPS_DIR/addons/$name"
	local patches=("$root"/patches/addons/"$name"-*.patch)
	[ -e "${patches[0]}" ] || patches=()

	mkdir -p "$dir"
	if [ ! -d "$dir/.git" ]; then
		git -C "$dir" init -q
	fi
	if [ "$(git -C "$dir" remote get-url origin 2>/dev/null || true)" != "$ADDONS_GIT_URL/$name" ]; then
		git -C "$dir" remote remove origin 2>/dev/null || true
		git -C "$dir" remote add origin "$ADDONS_GIT_URL/$name"
	fi

	# The stamp says what the tree looked like when this script finished:
	# the commit, the patches and the whole state of the tree (staged and
	# unstaged edits, untracked files; ignored build output does not count).
	state() {
		{ git -C "$dir" status --porcelain --untracked-files=all
		  git -C "$dir" diff HEAD
		  git -C "$dir" ls-files --others --exclude-standard -z | xargs -0 -r -I{} sha256sum "$dir/{}"
		} 2>/dev/null | sha256sum | cut -d' ' -f1
	}
	local want have="" patchsum="none"
	if [ "${#patches[@]}" -gt 0 ]; then
		patchsum="$(cat "${patches[@]}" | sha256sum | cut -d' ' -f1)"
	fi
	local stamp="$dir/.git/yq2-browser-stamp"
	[ -f "$stamp" ] && have="$(cat "$stamp")"
	want="$sha $patchsum $(state)"
	if [ "$(git -C "$dir" rev-parse -q --verify HEAD 2>/dev/null || true)" = "$sha" ] && [ "$have" = "$want" ]; then
		echo "fetch-addons.sh: $name: $tag ($sha) ready"
		return 0
	fi

	if ! git -C "$dir" cat-file -e "$sha^{commit}" 2>/dev/null; then
		echo "fetch-addons.sh: $name: fetching $tag"
		git -C "$dir" fetch -q --depth 1 origin "$sha" 2>/dev/null ||
			git -C "$dir" fetch -q --depth 1 origin "refs/tags/$tag:refs/tags/$tag"
	fi
	if ! git -C "$dir" cat-file -e "$sha^{commit}" 2>/dev/null; then
		echo "fetch-addons.sh: $name: $tag does not give commit $sha" >&2
		exit 1
	fi

	git -C "$dir" checkout -q -f --detach "$sha"
	git -C "$dir" reset -q --hard "$sha"
	git -C "$dir" clean -q -fd
	local p
	for p in "${patches[@]}"; do
		git -C "$dir" apply --whitespace=nowarn "$p"
		echo "fetch-addons.sh: $name: applied ${p##*/}"
	done

	if [ "$(git -C "$dir" rev-parse HEAD)" != "$sha" ]; then
		echo "fetch-addons.sh: $name: checkout is not $sha" >&2
		exit 1
	fi
	echo "$sha $patchsum $(state)" >"$stamp"
	echo "fetch-addons.sh: $name: $tag ($sha) ready in $dir"
}

for a in "${ADDONS[@]}"; do
	read -r name tag sha <<<"$a"
	if [ "${#wanted[@]}" -gt 0 ]; then
		skip=1
		for w in "${wanted[@]}"; do [ "$w" = "$name" ] && skip=0; done
		[ "$skip" = 1 ] && continue
	fi
	fetch_one "$name" "$tag" "$sha"
done
