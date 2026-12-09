#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Puts the Quake II demo archive and its licence into the directory a site is served from, for web/config.js's
# data.demo (url q2-314-demo-x86.exe, license license.txt):
#
#   scripts/fetch-demo-for-deploy.sh DIR          # DIR: the deploy directory (default build-web/release)
#   scripts/fetch-demo-for-deploy.sh --demo-exe FILE DIR   # use an already downloaded archive (checked)
#
# The archive is served UNMODIFIED, with license.txt beside it (id Software's demo licence allows free electronic
# redistribution only that way, doc/browser-port/PLAN.md, D14). It is downloaded from the source and checked by
# scripts/fetch-test-data.sh (size, MD5 and SHA-256; the SHA-256 is the one in web/config.js, which makes the page
# check the same file). Nothing else is hosted: the 3.20 point release must never be (D14).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
args=()
dir=""
while [ $# -gt 0 ]; do
	case "$1" in
		--demo-exe) args+=(--demo-exe "${2:?--demo-exe needs a file}"); shift 2 ;;
		-h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		-*) echo "fetch-demo-for-deploy.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
		*) dir="$1"; shift ;;
	esac
done
dir="${dir:-$root/build-web/release}"
mkdir -p "$dir"
"$root/scripts/fetch-test-data.sh" --archive-only --dest "$dir" "${args[@]}"
echo "fetch-demo-for-deploy.sh: $dir now has q2-314-demo-x86.exe and license.txt; web/config.js (data.demo) names them"
