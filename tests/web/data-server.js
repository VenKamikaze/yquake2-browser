// SPDX-License-Identifier: GPL-2.0-or-later
//
// A page server for the game-data tests (adapted from doomlegacy-browser tests/web/data-server.js): the build next to
// the real web/config.js (the build's copy), the demo archive from testdata/, a log of every request, and a way to make
// the archive's answer go wrong the way a real network does.
//
//   const s = await dataServer({ routes: { '/x': Buffer }, config: 'window.Q2_CONFIG = ...' });
//   s.mode['/q2-314-demo-x86.exe'] = 'truncate' | 'short' | 'flip' | '404' | 'slow';  s.log (urls requested)
//   s.base, s.close()
//
// truncate: the connection dies half way through (content-length promised more); short: a whole, shorter body (a cut-off
// file that arrived as if complete); flip: the same size with one byte changed; 404; slow: 1 MB steps, 25 ms apart;
// 'status:403' (any code): that answer with a short text; 'redirect:URL': a 302 to URL. s.reqs: 'METHOD /path' of every
// request; s.etag[url] = '"x"' makes that path send an ETag; 'nohead': a HEAD gets 405; 'chunked': no Content-Length; s.gets(url) counts the GETs of one path (a HEAD is not one).
'use strict';
const http = require('http');
const fs = require('fs');
const path = require('path');
const t = require('./lib.js');

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.wasm': 'application/wasm', '.txt': 'text/plain; charset=utf-8' };
const DEMO = path.join(t.root, 'testdata', 'q2-314-demo-x86.exe');

async function dataServer(opts) {
  opts = opts || {};
  const routes = Object.assign({}, opts.routes || {});
  if (opts.demo !== false) {
    routes['/q2-314-demo-x86.exe'] = fs.readFileSync(DEMO);
    routes['/license.txt'] = fs.readFileSync(path.join(t.root, 'testdata', 'license.txt'));
  }
  if (opts.config !== undefined) { routes[(opts.mount || '') + '/config.js'] = Buffer.from(opts.config); }
  const mode = {}, log = [], reqs = [], etag = {};
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url.split('?')[0]);
    log.push(url);
    reqs.push(req.method + ' ' + url);
    let body = routes[url];
    if (!body) {
      // opts.mount ('/quake2'): the page lives in that folder of the site (the build is served below it)
      const below = opts.mount && url.startsWith(opts.mount + '/') ? url.slice(opts.mount.length) : url;
      const file = path.join(t.BUILD, path.normalize(below === '/' ? '/index.html' : below));
      if (file.startsWith(t.BUILD + path.sep) && fs.existsSync(file) && fs.statSync(file).isFile()) {
        res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Content-Length': fs.statSync(file).size, 'Cache-Control': 'no-store' });
        fs.createReadStream(file).pipe(res);
        return;
      }
      res.writeHead(404); res.end('not found'); return;
    }
    const m = mode[url];
    if (typeof m === 'string' && m.startsWith('status:')) { res.writeHead(+m.slice(7), { 'Content-Type': 'text/plain' }); res.end('no'); return; }
    if (typeof m === 'string' && m.startsWith('redirect:')) { res.writeHead(302, { Location: m.slice(9) }); res.end(); return; }
    const type = TYPES[path.extname(url)] || 'application/octet-stream';
    if (m === '404') { res.writeHead(404); res.end('gone'); return; }
    if (m === 'nohead' && req.method === 'HEAD') { res.writeHead(405, { Allow: 'GET' }); res.end(); return; }
    const hdr = { 'Content-Type': type, 'Cache-Control': 'no-store' };
    if (etag[url]) { hdr.ETag = etag[url]; }
    if (m === 'chunked') {    // no Content-Length: the body is as long as it turns out to be
      res.writeHead(200, hdr);
      let at = 0;
      const step = () => { if (at >= body.length) { res.end(); return; } res.write(body.subarray(at, at + 65536)); at += 65536; setImmediate(step); };
      step();
      return;
    }
    if (m === 'short') { body = body.subarray(0, Math.floor(body.length * 0.6)); }
    if (m === 'flip') { body = Buffer.from(body); body[Math.floor(body.length / 2)] ^= 0x55; }
    res.writeHead(200, Object.assign({ 'Content-Length': body.length }, hdr));
    if (m === 'truncate') {
      res.write(body.subarray(0, Math.floor(body.length / 2)), () => setTimeout(() => req.socket.destroy(), 50));
      return;
    }
    if (m === 'slow') {
      let at = 0;
      const step = () => {
        if (at >= body.length) { res.end(); return; }
        res.write(body.subarray(at, at + 1048576)); at += 1048576;
        setTimeout(step, 25);
      };
      step();
      return;
    }
    res.end(body);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    server, mode, log, reqs, routes, etag,
    base: `http://127.0.0.1:${server.address().port}${opts.mount || ''}/index.html`,
    count: (u) => log.filter((x) => x === u).length,
    gets: (u) => reqs.filter((x) => x === 'GET ' + u).length,
    close: () => new Promise((r) => { server.close(r); if (server.closeAllConnections) { server.closeAllConnections(); } }),
  };
}
module.exports = { dataServer, DEMO };
