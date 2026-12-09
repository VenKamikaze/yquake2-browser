#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Builds and runs the native unit tests of the networking code
# (tests/net/*.c) with the system compiler:
#
#   scripts/test-native-unit.sh            # plain, then with ASan + UBSan
#   scripts/test-native-unit.sh --plain    # only the plain build
#   scripts/test-native-unit.sh --asan     # only the sanitizer build
#
# test_sha256.c and test_md5.c check the SHA-256 and MD5 the server uses to recognise id's paks;
# test_net_frag.c tests the fragmentation shim alone; test_frag_vnet_loopback.c
# runs it over vnet's loopback backend with impairment (SEEDS, default
# "1 2 3 4": one run each). Needs ext/vnet (git submodule update --init).
# With the addons fetched it also runs tests/addons/coopspawn.sh.
# Objects and programs go to build/unit/ (git-ignored). CC picks the compiler.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cc="${CC:-cc}"
seeds="${SEEDS:-1 2 3 4}"
modes=(plain asan)
case "${1:-}" in
	--plain) modes=(plain) ;;
	--asan) modes=(asan) ;;
	"") ;;
	-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
	*) echo "test-native-unit.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
esac

vnet="$root/ext/vnet"
[ -f "$vnet/include/vnet.h" ] || { echo "test-native-unit.sh: ext/vnet is not checked out: git submodule update --init" >&2; exit 2; }

for mode in "${modes[@]}"; do
	out="$root/build/unit/$mode"
	mkdir -p "$out"
	flags=(-std=c11 -Wall -Wextra -g -O1)
	[ "$mode" = asan ] && flags+=(-fsanitize=address,undefined -fno-sanitize-recover=undefined -fno-omit-frame-pointer)
	echo "== $mode: test_net_frag"
	"$cc" "${flags[@]}" -I"$root/src/backends/generic/header" \
		"$root/tests/net/test_net_frag.c" "$root/src/backends/generic/net_frag.c" \
		-o "$out/test_net_frag"
	"$out/test_net_frag"

	echo "== $mode: test_sha256"
	"$cc" "${flags[@]}" -I"$root/src/common" "$root/tests/net/test_sha256.c" "$root/src/common/sha256.c" \
		-o "$out/test_sha256"
	"$out/test_sha256"
	echo "== $mode: test_md5"
	"$cc" "${flags[@]}" -I"$root/src/common" "$root/tests/net/test_md5.c" "$root/src/common/md5.c" \
		-o "$out/test_md5"
	"$out/test_md5"

	echo "== $mode: test_frag_vnet_loopback"
	# vnet is built with its own flags, as the Makefile does.
	"$cc" "${flags[@]}" -D_POSIX_C_SOURCE=200809L -I"$vnet/include" -I"$vnet/src" \
		-I"$root/src/backends/generic/header" \
		"$root/tests/net/test_frag_vnet_loopback.c" "$root/src/backends/generic/net_frag.c" \
		"$vnet"/src/*.c -o "$out/test_frag_vnet_loopback"
	for seed in $seeds; do
		"$out/test_frag_vnet_loopback" "$seed"
	done
done

# The addons' co-op spawn patch and the fetch script's repairs, for the addons
# scripts/fetch-addons.sh has fetched.
spawn=()
for a in xatrix rogue; do
	[ -f "${DEPS_DIR:-$root/build-deps}/addons/$a/src/player/client.c" ] && spawn+=("$a")
done
if [ "${#spawn[@]}" -gt 0 ]; then
	echo "== coopspawn (${spawn[*]})"
	"$root/tests/addons/coopspawn.sh" "${spawn[@]}"
	if [ -d "${DEPS_DIR:-$root/build-deps}/addons/xatrix/.git" ]; then
		echo "== fetch-addons repairs"
		"$root/tests/addons/fetch.sh"
	fi
fi
echo "test-native-unit.sh: all passed"
