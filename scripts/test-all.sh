#!/usr/bin/env bash
# SPDX-License-Identifier: GPL-2.0-or-later
#
# One-shot runner for every test of the repository: the native unit tests, the game ABI check, the relay tests, the
# browser suites in tests/web and the deployment test tests/deploy. Prints one line per step and a summary; exits 0 only
# if every step that ran passed, 1 if any failed, 2 for a bad command line or set-up. Each step's output goes to
# build/test-all/NAME.log (the end of a failed step's log is printed).
#
#   scripts/test-all.sh                   # build what is needed, then everything (about 25 minutes)
#   scripts/test-all.sh --skip-slow       # leave out the two longest steps (web-lobby, web-netplay: about 15 of the 25 minutes)
#   scripts/test-all.sh --skip-browser    # no Chromium: leaves out web-* and deploy (the native, ABI and relay steps run)
#   scripts/test-all.sh --no-build        # use the existing builds (otherwise the build scripts run first; they are
#                                         # incremental, and need the toolchains: scripts/setup.sh, setup-emsdk.sh)
#   scripts/test-all.sh --only REGEX      # only the steps whose name matches (grep -E), e.g. --only 'unit|abi|deploy'
#   scripts/test-all.sh --list            # the step names, with their kind and what they need
#   scripts/test-all.sh --fail-fast       # stop at the first failed step (default: run them all)
#   scripts/test-all.sh --verbose         # also show every step's output as it runs
#
# Steps (name: what): unit: tests/net C unit tests, plain and ASan/UBSan (scripts/test-native-unit.sh); abi:
# scripts/check-game-abi.sh on every built game module; net-relay, net-errors: tests/net/test-relay.sh and
# test-relay-errors.sh (q2ded and q2probe through a local relay; UDP port 27910 must be free); web-NAME: node
# tests/web/NAME.js (web-missing-import: tests/web/missing-import.sh); deploy: tests/deploy/check-deploy.sh (the
# deployment guide, followed with the packaged site). The web and deploy steps need Playwright's Chromium (npm ci: the
# version package.json pins; PLAYWRIGHT_BROWSERS_PATH, never `playwright install`), the build (scripts/build-wasm.sh)
# and the demo data (scripts/fetch-test-data.sh); with EMSDK_DIR set the build step can set up and use an existing
# Emscripten (scripts/setup-emsdk.sh).
#
# Nothing is left running: every step runs in its own process group, which is stopped when the step ends, and at the
# end a process of the kinds the tests start (relay, q2ded, q2probe, the native client, Chromium, Xvfb) that was not
# there when the runner started is stopped and counted as a failure of its own ("leftover").
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$root"
logdir="$root/build/test-all"

skip_slow=0 skip_browser=0 build=1 only="" fail_fast=0 verbose=0 list=0
while [ $# -gt 0 ]; do
	case "$1" in
		--skip-slow) skip_slow=1 ;;
		--skip-browser) skip_browser=1 ;;
		--no-build) build=0 ;;
		--only) only="${2:?--only needs a regular expression}"; shift ;;
		--list) list=1 ;;
		--fail-fast) fail_fast=1 ;;
		--verbose) verbose=1 ;;
		-h|--help) sed -n '2,/^set -uo/p' "${BASH_SOURCE[0]}" | sed '$d;s/^# \{0,1\}//'; exit 0 ;;
		*) echo "test-all.sh: unknown option $1 (see --help)" >&2; exit 2 ;;
	esac
	shift
done

# name|kind|command     kind: native, browser; slow marks the long ones
steps=(
	"unit|native|scripts/test-native-unit.sh"
	"abi|native|abi_all"
	"net-relay|native|tests/net/test-relay.sh"
	"net-errors|native|tests/net/test-relay-errors.sh"
	"web-smoke|browser|node tests/web/smoke.js"
	"web-gameload|browser|node tests/web/gameload.js"
	"web-missing-import|browser|tests/web/missing-import.sh"
	"web-gamedata-table|browser|node tests/web/gamedata-table.js"
	"web-data|browser|node tests/web/data.js"
	"web-persist|browser|node tests/web/persist.js"
	"web-keys|browser|node tests/web/keys.js"
	"web-point320|browser|node tests/web/point320.js"
	"web-mods|browser|node tests/web/mods.js"
	"web-lobby|browser slow|node tests/web/lobby.js"
	"web-netplay|browser slow|node tests/web/netplay.js"
	"deploy|browser|tests/deploy/check-deploy.sh"
)

abi_all() {	# every built game module against the ABI list
	local f n=0 rc=0
	for f in build-web/release/*/game.wasm; do
		[ -f "$f" ] || continue
		n=$((n + 1))
		echo "== $f"
		scripts/check-game-abi.sh "$f" || rc=1
	done
	[ "$n" -gt 0 ] || { echo "no game module in build-web/release/*/: run scripts/build-wasm.sh"; return 1; }
	return $rc
}

if [ "$list" = 1 ]; then
	for s in "${steps[@]}"; do IFS='|' read -r n k c <<<"$s"; printf '%-20s %-14s %s\n' "$n" "$k" "$c"; done
	exit 0
fi
if [ -n "$only" ]; then
	echo | grep -Eq "$only" 2>/dev/null
	[ $? -le 1 ] || { echo "test-all.sh: bad regular expression for --only" >&2; exit 2; }
fi

mkdir -p "$logdir"
rm -f "$logdir"/*.log

# ---- processes -----------------------------------------------------------------------------------------------------
# (matched by the name of the program, not its command line, which a path of this repository would match too)
kinds=(vnet-relay q2ded q2probe quake2 chrome headless_shell Xvfb xvfb-run)
snapshot() { local k; for k in "${kinds[@]}"; do pgrep -x "$k" 2>/dev/null; done; }
base_pids="$(snapshot | sort -u)"
stop_group() {	# PGID: TERM, a moment, then KILL
	local g="$1" i
	kill -TERM -- "-$g" 2>/dev/null || return 0
	for i in 1 2 3 4 5 6 7 8 9 10; do kill -0 -- "-$g" 2>/dev/null || return 0; sleep 0.2; done
	kill -KILL -- "-$g" 2>/dev/null
}
cur_pgid=""
on_exit() {
	[ -n "$cur_pgid" ] && stop_group "$cur_pgid"
	cur_pgid=""
}
trap on_exit EXIT
trap 'echo; echo "test-all.sh: interrupted" >&2; exit 130' INT TERM

# ---- running a step ------------------------------------------------------------------------------------------------
results=()	# "name|status|seconds"
nfail=0
run_step() {	# NAME COMMAND...
	local name="$1"; shift
	local log="$logdir/$name.log" t0 rc
	t0=$SECONDS
	printf '%-22s ' "$name"
	# A process group of its own (setsid), so that everything the step started can be stopped as one.
	if [ "$verbose" = 1 ]; then
		echo
		setsid bash -c "$*" > >(tee "$log") 2>&1 < /dev/null &
	else
		setsid bash -c "$*" > "$log" 2>&1 < /dev/null &
	fi
	local pid=$!
	cur_pgid="$pid"
	wait "$pid"; rc=$?
	[ "$verbose" = 1 ] && sleep 0.2
	stop_group "$pid"; cur_pgid=""
	if [ "$rc" = 0 ]; then
		echo "PASS  ($((SECONDS - t0)) s)"
		results+=("$name|PASS|$((SECONDS - t0))")
	else
		echo "FAIL  ($((SECONDS - t0)) s, status $rc, log $log)"
		results+=("$name|FAIL|$((SECONDS - t0))")
		nfail=$((nfail + 1))
		[ "$verbose" = 1 ] || { echo "    ---- end of $name.log ----"; tail -n 15 "$log" | sed 's/^/    /'; echo "    ----"; }
	fi
	[ "$rc" = 0 ] || [ "$fail_fast" = 0 ] || finish
}
skip_step() {
	printf '%-22s SKIP  (%s)\n' "$1" "$2"
	results+=("$1|SKIP|0")
}

finish() {
	# leftovers: a process of the kinds above that was not there at the start and is still alive (a zombie is not; a
	# process that is only just exiting gets a few seconds)
	local p left="" i
	for i in 1 2 3 4 5 6 7 8 9 10 11 12; do
		left=""
		for p in $(snapshot | sort -u); do
			grep -qx "$p" <<<"$base_pids" && continue
			[ -r "/proc/$p/stat" ] || continue
			case "$(sed 's/^[^)]*) //' "/proc/$p/stat" 2>/dev/null | cut -c1)" in Z|X|"") continue ;; esac
			left="$left $p"
		done
		[ -z "$left" ] && break
		sleep 0.5
	done
	if [ -n "$left" ]; then
		local desc=""
		for p in $left; do
			desc="$desc $p($(tr '\0' ' ' < /proc/$p/cmdline 2>/dev/null | cut -c1-50))"
			kill -KILL "$p" 2>/dev/null
		done
		echo "leftover processes, stopped:$desc"
		results+=("leftover|FAIL|0"); nfail=$((nfail + 1))
	fi
	echo
	echo "==== summary ===="
	local r n s t npass=0 nskip=0
	for r in "${results[@]}"; do
		IFS='|' read -r n s t <<<"$r"
		printf '  %-22s %-5s %s\n' "$n" "$s" "$([ "$s" = SKIP ] && echo - || echo "${t} s")"
		[ "$s" = PASS ] && npass=$((npass + 1)); [ "$s" = SKIP ] && nskip=$((nskip + 1))
	done
	echo "$npass passed, $nfail failed, $nskip skipped, $((SECONDS)) s in all"
	if [ "$nfail" = 0 ]; then echo "RESULT: PASS"; exit 0; fi
	echo "RESULT: FAIL"; exit 1
}

# ---- the build, then the tests -------------------------------------------------------------------------------------
want() { [ -z "$only" ] || echo "$1" | grep -Eq "$only"; }

if [ "$build" = 1 ]; then
	# (the build steps are only run when a test that is going to run needs them)
	need_native=0 need_wasm=0 need_browser=0
	for s in "${steps[@]}"; do
		IFS='|' read -r n k c <<<"$s"
		want "$n" || continue
		[[ "$k" == *slow* && "$skip_slow" = 1 ]] && continue
		[[ "$k" == browser* && "$skip_browser" = 1 ]] && continue
		case "$n" in unit) ;; *) need_data=1 ;; esac
		case "$n" in net-*|deploy) need_native=1 ;; esac
		[ "$n" = abi ] || [[ "$k" == browser* ]] && need_wasm=1
		[[ "$k" == browser* ]] && need_browser=1
	done
	[ "${need_data:-0}" = 1 ] && run_step build-data "scripts/fetch-test-data.sh"
	if [ "$need_native" = 1 ]; then
		run_step build-native "scripts/build-native.sh"
		run_step build-relay "scripts/build-relay.sh"
	fi
	if [ "$need_wasm" = 1 ]; then
		run_step build-wasm "scripts/build-wasm.sh"
	fi
	if [ "$need_browser" = 1 ] && [ ! -d node_modules/playwright ] && command -v npm >/dev/null; then
		run_step build-npm "npm ci --ignore-scripts"
	fi
	[ "$nfail" = 0 ] || { echo "test-all.sh: a build step failed; the tests were not run"; finish; }
fi

for s in "${steps[@]}"; do
	IFS='|' read -r n k c <<<"$s"
	want "$n" || continue
	if [[ "$k" == *slow* && "$skip_slow" = 1 ]]; then skip_step "$n" "--skip-slow"; continue; fi
	if [[ "$k" == browser* && "$skip_browser" = 1 ]]; then skip_step "$n" "--skip-browser"; continue; fi
	run_step "$n" "$(declare -f abi_all); $c"
done
finish
