#!/usr/bin/env node
/*
 * Runs the gameload test (gameload.c) in node and in headless Chromium.
 *
 *   node tests/web/gameload.js [build-web] [--games=baseq2,ctf]
 *
 * Expects <build-web>/test/gameload.{js,wasm} and
 * <build-web>/release/<game>/game.wasm for baseq2, ctf, xatrix and rogue
 * (scripts/build-wasm.sh; --games limits the list). Each game module is
 * written to /<game>/game.wasm in the in-memory file system before main()
 * runs, as the browser loader does, and loaded with dlopen() by the test,
 * which calls GetGameAPI() and Init(). Needs Playwright (require('../tools/playwright.js'))
 * for the browser part. Exits non-zero on failure.
 */

'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const TIMEOUT_MS = 60000;

const positional = process.argv.slice(2).filter((a) => !a.startsWith('--'));
const buildDir = path.resolve(positional[0] || path.join(__dirname, '..', '..', 'build-web'));
const testJs = path.join(buildDir, 'test', 'gameload.js');
const gamesArg = process.argv.find((a) => a.startsWith('--games='));
// default: every module the build has (baseq2 is required; a NO_ADDONS=1 build has no addons, which is said)
const games = gamesArg ? gamesArg.slice(8).split(',') : ['baseq2', 'ctf', 'xatrix', 'rogue'].filter((g) => {
  const there = fs.existsSync(path.join(buildDir, 'release', g, 'game.wasm'));
  if (!there && g !== 'baseq2') { console.log(`gameload: skipping ${g}: no ${g}/game.wasm in this build (NO_ADDONS=1)`); }
  return there || g === 'baseq2';
});
const childArg = process.argv.find((a) => a.startsWith('--node-child='));

function wasmOf(game) {
	return path.join(buildDir, 'release', game, 'game.wasm');
}

/* Runs in a child process: the Emscripten module in node. */
function nodeChild(gameName) {
	const game = fs.readFileSync(wasmOf(gameName));
	const Module = {
		arguments: [`/${gameName}/game.wasm`], // not this script's process.argv
		preRun: [() => {
			Module.FS.mkdir(`/${gameName}`);
			Module.FS.writeFile(`/${gameName}/game.wasm`, game);
		}],
		print: (line) => console.log(line),
		printErr: (line) => console.error(line),
	};

	// Like a <script> tag: the generated code picks up a predefined Module
	// (with require() it would only see its own, hoisted, variable).
	const run = new Function('Module', 'require', '__filename', '__dirname',
		fs.readFileSync(testJs, 'utf8'));
	run(Module, require, testJs, path.dirname(testJs));
}

function verdict(label, lines) {
	const pass = lines.some((l) => l === 'gameload: PASS');
	const fail = lines.some((l) => l.includes('FAIL') || l.includes('Aborted') || l.startsWith('PAGEERROR'));

	if (pass && !fail) {
		console.log(`PASS gameload (${label})`);
		return true;
	}

	console.log(`FAIL gameload (${label}), output:`);
	console.log(lines.map((l) => `  ${l}`).join('\n'));
	return false;
}

function runNode(game) {
	const res = childProcess.spawnSync(process.execPath, [__filename, buildDir, `--node-child=${game}`], {
		encoding: 'utf8',
		timeout: TIMEOUT_MS,
	});
	const lines = `${res.stdout}\n${res.stderr}`.split('\n').filter((l) => l !== '');

	if (res.status !== 0) {
		lines.push(`FAIL: node exited with status ${res.status} ${res.signal || ''}`);
	}

	return verdict(`${game}, node`, lines);
}

const PAGE = (game) => `<!doctype html>
<html><head><meta charset="utf-8"><title>gameload</title></head><body>
<script>
fetch('/release/${game}/game.wasm').then((r) => {
	if (!r.ok) throw new Error('fetching game.wasm: ' + r.status);
	return r.arrayBuffer();
}).then((game) => {
	window.Module = {
		preRun: [() => {
			Module.FS.mkdir('/${game}');
			Module.FS.writeFile('/${game}/game.wasm', new Uint8Array(game));
		}],
		arguments: ['/${game}/game.wasm'],
		print: (line) => console.log(line),
		printErr: (line) => console.error(line),
	};
	const s = document.createElement('script');
	s.src = '/test/gameload.js';
	document.body.appendChild(s);
}).catch((e) => console.error('PAGEERROR ' + e));
</script></body></html>`;

const TYPES = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.html': 'text/html' };

function serve() {
	const server = http.createServer((req, res) => {
		const url = decodeURIComponent(req.url.split('?')[0]);

		if (url === '/') {
			const game = new URL(req.url, 'http://x').searchParams.get('game');
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end(PAGE(/^[a-z0-9]+$/.test(game) ? game : 'baseq2'));
			return;
		}

		const file = path.join(buildDir, path.normalize(url));

		if (!file.startsWith(buildDir + path.sep)) {
			res.writeHead(403);
			res.end();
			return;
		}

		fs.readFile(file, (err, data) => {
			if (err) {
				res.writeHead(404);
				res.end();
				return;
			}
			res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
			res.end(data);
		});
	});

	return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

async function runBrowser(game) {
	let playwright;

	try {
		playwright = require('../tools/playwright.js');
	} catch (e) {
		console.log(`FAIL gameload (chromium): cannot load playwright: ${e.message}`);
		return false;
	}

	const server = await serve();
	const browser = await playwright.chromium.launch();
	const lines = [];

	try {
		const page = await browser.newPage();
		let done;
		const finished = new Promise((resolve) => { done = resolve; });

		page.on('console', (msg) => {
			const text = msg.text();
			lines.push(text);
			if (text === 'gameload: PASS' || text.startsWith('gameload: FAIL') || text.startsWith('PAGEERROR')) {
				done();
			}
		});
		page.on('pageerror', (err) => {
			lines.push(`PAGEERROR ${err}`);
			done();
		});

		await page.goto(`http://127.0.0.1:${server.address().port}/?game=${game}`);

		let timer;
		const timeout = new Promise((resolve) => {
			timer = setTimeout(() => { lines.push('FAIL: timeout'); resolve(); }, TIMEOUT_MS);
		});
		await Promise.race([finished, timeout]);
		clearTimeout(timer);
	} finally {
		await browser.close();
		server.close();
	}

	return verdict(`${game}, chromium`, lines);
}

async function main() {
	if (childArg) {
		nodeChild(childArg.slice('--node-child='.length));
		return;
	}

	for (const f of [testJs, ...games.map(wasmOf)]) {
		if (!fs.existsSync(f)) {
			console.log(`FAIL gameload: ${f} not found, run scripts/build-wasm.sh`);
			process.exit(1);
		}
	}

	let ok = true;

	for (const game of games) {
		ok = runNode(game) && ok;
		ok = (await runBrowser(game)) && ok;
	}

	process.exit(ok ? 0 : 1);
}

main().catch((e) => {
	console.log(`FAIL gameload: ${e.stack || e}`);
	process.exit(1);
});
