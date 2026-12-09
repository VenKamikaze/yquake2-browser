#!/bin/sh
#
# Checks that a game module (game.wasm, an Emscripten side module) imports
# nothing but what the engine's main module exports, i.e. the symbols in
# stuff/emscripten/game-abi.txt. A module failing this check can't be
# loaded by quake2.wasm: either add the missing C library functions to
# game-abi.txt and rebuild the engine, or don't use them in the game.
#
#   stuff/emscripten/check-game-abi.sh [game.wasm [game-abi.txt]]
#
# Defaults: build-web/release/baseq2/game.wasm and the game-abi.txt next to
# this script. Needs node (emsdk has one); set NODE to use another binary.

set -eu

dir="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$dir/../.." && pwd)"
game="${1:-$root/build-web/release/baseq2/game.wasm}"
abi="${2:-$dir/game-abi.txt}"
NODE="${NODE:-node}"

if [ ! -f "$game" ]; then
	echo "check-game-abi: $game not found" >&2
	exit 1
fi

if [ ! -f "$abi" ]; then
	echo "check-game-abi: $abi not found" >&2
	exit 1
fi

exec "$NODE" -e '
"use strict";
const fs = require("fs");
const [game, abi] = process.argv.slice(1);

// Imports every side module has; the dynamic linker provides them.
const runtime = new Set(["memory", "__indirect_function_table",
	"__stack_pointer", "__memory_base", "__table_base", "__c_longjmp",
	"__cpp_exception"]);
// Exports the linker adds to every side module.
const linker = new Set(["__wasm_apply_data_relocs", "__wasm_call_ctors"]);

const allowed = new Set(fs.readFileSync(abi, "utf8").split(/\r?\n/)
	.map((l) => l.trim()).filter((l) => l !== "")
	.map((l) => l.startsWith("_") ? l.slice(1) : l));

let mod;
try {
	mod = new WebAssembly.Module(fs.readFileSync(game));
} catch (e) {
	console.error(`check-game-abi: ${game}: not a loadable wasm module: ${e.message}`);
	process.exit(1);
}

const missing = [];
let functions = 0;

for (const imp of WebAssembly.Module.imports(mod)) {
	const what = `${imp.module}.${imp.name} (${imp.kind})`;

	if (imp.module === "env" && imp.kind === "function") {
		functions++;
		if (!allowed.has(imp.name)) {
			missing.push(what);
		}
	} else if (imp.module === "GOT.func") {
		// address of a function, it must be exported as well
		if (!allowed.has(imp.name)) {
			missing.push(what);
		}
	} else if (imp.module === "env" && runtime.has(imp.name)) {
		// fine
	} else {
		// GOT.mem (data like stderr) and anything else is not exported
		missing.push(what);
	}
}

const exports = WebAssembly.Module.exports(mod)
	.map((e) => e.name).filter((n) => !linker.has(n));

if (!exports.includes("GetGameAPI")) {
	console.error(`check-game-abi: ${game}: does not export GetGameAPI`);
	process.exit(1);
}

if (exports.length > 1) {
	console.log(`check-game-abi: warning: ${game} also exports: ` +
		exports.filter((n) => n !== "GetGameAPI").join(" ") +
		" (build the game with -fvisibility=hidden)");
}

if (missing.length > 0) {
	console.error(`check-game-abi: ${game} imports symbols the engine does not export:`);
	for (const m of missing) {
		console.error(`  ${m}`);
	}
	console.error(`check-game-abi: add C library functions to ${abi} (with a leading _) and rebuild the engine`);
	process.exit(1);
}

console.log(`check-game-abi: ${game}: OK, ${functions} imported functions, all in ${abi}`);
' "$game" "$abi"
