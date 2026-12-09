#!/usr/bin/env node
/*
 * Runs the gameload test (gameload.c) in node and in headless Chromium.
 *
 *   node stuff/emscripten/test/gameload.test.js [build-web]
 *
 * Expects <build-web>/test/gameload.{js,wasm} and
 * <build-web>/release/baseq2/game.wasm (stuff/emscripten/build.sh). The
 * game module is written to /baseq2/game.wasm in the in-memory file system
 * before main() runs, as the browser loader does. Needs Playwright
 * (require('playwright')) for the browser part. Exits non-zero on failure.
 */

'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');

const TIMEOUT_MS = 60000;

const buildDir = path.resolve(process.argv[2] && !process.argv[2].startsWith('--')
	? process.argv[2]
	: path.join(__dirname, '..', '..', '..', 'build-web'));
const testJs = path.join(buildDir, 'test', 'gameload.js');
const gameWasm = path.join(buildDir, 'release', 'baseq2', 'game.wasm');

/* Runs in a child process: the Emscripten module in node. */
function nodeChild() {
	const game = fs.readFileSync(gameWasm);
	const Module = {
		arguments: [], // not this script's process.argv
		preRun: [() => {
			Module.FS.mkdir('/baseq2');
			Module.FS.writeFile('/baseq2/game.wasm', game);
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

function runNode() {
	const res = childProcess.spawnSync(process.execPath, [__filename, buildDir, '--node-child'], {
		encoding: 'utf8',
		timeout: TIMEOUT_MS,
	});
	const lines = `${res.stdout}\n${res.stderr}`.split('\n').filter((l) => l !== '');

	if (res.status !== 0) {
		lines.push(`FAIL: node exited with status ${res.status} ${res.signal || ''}`);
	}

	return verdict('node', lines);
}

const PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>gameload</title></head><body>
<script>
fetch('/release/baseq2/game.wasm').then((r) => {
	if (!r.ok) throw new Error('fetching game.wasm: ' + r.status);
	return r.arrayBuffer();
}).then((game) => {
	window.Module = {
		preRun: [() => {
			Module.FS.mkdir('/baseq2');
			Module.FS.writeFile('/baseq2/game.wasm', new Uint8Array(game));
		}],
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
			res.writeHead(200, { 'Content-Type': 'text/html' });
			res.end(PAGE);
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

async function runBrowser() {
	let playwright;

	try {
		playwright = require('playwright');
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

		await page.goto(`http://127.0.0.1:${server.address().port}/`);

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

	return verdict('chromium', lines);
}

async function main() {
	if (process.argv.includes('--node-child')) {
		nodeChild();
		return;
	}

	for (const f of [testJs, gameWasm]) {
		if (!fs.existsSync(f)) {
			console.log(`FAIL gameload: ${f} not found, run stuff/emscripten/build.sh`);
			process.exit(1);
		}
	}

	const nodeOk = runNode();
	const browserOk = await runBrowser();

	process.exit(nodeOk && browserOk ? 0 : 1);
}

main().catch((e) => {
	console.log(`FAIL gameload: ${e.stack || e}`);
	process.exit(1);
});
