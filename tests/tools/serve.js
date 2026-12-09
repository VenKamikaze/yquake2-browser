#!/usr/bin/env node
// SPDX-License-Identifier: GPL-2.0-or-later
//
// A static file server for the browser build: serves build-web/release (the page, quake2.js and .wasm,
// baseq2/game.wasm) and, next to the page, the test data from testdata/ (scripts/fetch-test-data.sh): every file
// there at its path below testdata/, e.g. /baseq2/pak0.pak, which is config.js's default data. 127.0.0.1 only.
// Used by the browser tests and by scripts/serve-wasm.sh.
// Adapted from doomlegacy-browser tests/tools/serve.js.
//
//   node tests/tools/serve.js [--port N] [--root DIR] [--mount /url=FILE]...
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');

const repo = path.resolve(__dirname, '..', '..');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
};

// Every file below testdata/, as {'/rel/path': file}.
function dataMounts() {
  const m = {};
  const td = path.join(repo, 'testdata');
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) m['/' + path.relative(td, p).split(path.sep).join('/')] = p;
    }
  };
  if (fs.existsSync(td)) walk(td);
  return m;
}

// The request handler: root is the build's release directory, mounts {'/url': 'file'} are added to the test data.
function makeHandler(root, mounts) {
  const all = Object.assign(dataMounts(), mounts || {});
  return (req, res) => {
    let url;
    try { url = decodeURIComponent(req.url.split('?')[0]); } catch (e) { res.writeHead(400); res.end('bad url'); return; }
    let file = all[url];
    if (!file) {
      const rel = path.normalize(url === '/' ? '/index.html' : url);
      file = path.join(root, rel);
      if (!file.startsWith(root + path.sep)) { res.writeHead(403); res.end(); return; }
    }
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) { res.writeHead(404); res.end('not found'); return; }
      res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store' });
      fs.createReadStream(file).pipe(res);
    });
  };
}

function serve(root, mounts, port) {
  const server = http.createServer(makeHandler(path.resolve(root), mounts));
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port || 0, '127.0.0.1', () => resolve(server));
  });
}
module.exports = { serve, makeHandler, dataMounts, repo };

if (require.main === module) {
  let port = 8000, root = process.env.WASM_DIR ? path.resolve(process.env.WASM_DIR) : path.join(repo, 'build-web', 'release');
  const mounts = {};
  const a = process.argv.slice(2);
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--port') port = +a[++i];
    else if (a[i] === '--root') root = path.resolve(a[++i]);
    else if (a[i] === '--mount') { const [u, f] = a[++i].split('='); mounts[u] = path.resolve(f); }
    else { console.error('unknown option ' + a[i]); process.exit(2); }
  }
  if (!fs.existsSync(path.join(root, 'quake2.wasm'))) { console.error(root + '/quake2.wasm not found: run scripts/build-wasm.sh'); process.exit(1); }
  serve(root, mounts, port).then((s) => {
    const have = fs.existsSync(path.join(repo, 'testdata', 'baseq2', 'pak0.pak'));
    console.log(`serving ${root}\nopen http://127.0.0.1:${s.address().port}/` +
      (have ? '' : '\n(no testdata/baseq2/pak0.pak, the page\'s default data: run scripts/fetch-test-data.sh)'));
  }, (e) => { console.error(e.message); process.exit(1); });
}
