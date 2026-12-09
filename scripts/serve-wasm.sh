#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Serves the browser build and the test data on http://127.0.0.1:PORT/
# (default 8000), for playing and for the tests' ?test=1 hooks.
#
#   scripts/serve-wasm.sh [PORT]
#
# Needs scripts/build-wasm.sh and scripts/fetch-test-data.sh first (and
# Node.js for the server, tests/tools/serve.js). Serves build-web/release
# (WASM_DIR=DIR serves another build) with testdata/ next to the page, so
# the page's default data (web/config.js: baseq2/pak0.pak) is found.
# Adapted from doomlegacy-browser scripts/serve-wasm.sh.
set -euo pipefail
case "${1:-}" in -h|--help) sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;; esac
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
exec node "$root/tests/tools/serve.js" --port "${1:-8000}"
