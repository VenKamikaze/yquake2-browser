// SPDX-License-Identifier: GPL-2.0-or-later
//
// Game data for the browser build (doc/browser-port/PLAN.md, C7, D14): the demo archive downloaded, checked and read in
// the browser; the player's own retail files (folder, files or zip); the 3.20 point release dropped onto the page; all
// kept in the page's own IndexedDB database across visits. No page code here: page.js shows the progress and the
// messages and writes the files into the game's data directory.
// Adapted from VenKamikaze/doomlegacy-browser web/data.js (SHA-256 with a plain JavaScript fallback, the error kinds,
// the progress download, the IndexedDB helpers) and web/pwads.js (reading a zip's central directory, inflating with
// DecompressionStream, CRC-32); the Quake II parts (paks, game directories, the 3.20 flow) are this port's.
//
//   Q2Data.loadDemo(cfg, hooks, progress)       the demo archive of config.js (data.demo): from the browser's copy, or
//                                               downloaded (progress), checked (size, SHA-256) and extracted
//   Q2Data.addFiles(items, hooks, progress)     the player's own files; items come from collect()
//   Q2Data.addPoint320(bytes, cfg, hooks, progress)  the 3.20 .exe the player dropped (never downloaded by the page)
//   Q2Data.install(FS, dataDir, progress)       writes everything kept into the game's data directory
//   Q2Data.list(), Q2Data.forgetAll(), Q2Data.askPersistent(), Q2Data.sha256(bytes), Q2Data.zip, Q2Data.errors
//
// A failure is a DataError with `kind` (http, network, truncated, size, corrupt, nozip, nopak0, wrongfile, quota, storage,
// cancelled) and a message in plain words, which the page shows as it is.
//
// The cache is an IndexedDB database of its own, "yq2-data" (not the game's home folder, which is IDBFS): store "files",
// one record per file, key = its path below the data directory (baseq2/pak0.pak): { key, bytes (ArrayBuffer), size,
// sha256 (of pak files and mods' game.wasm), source: 'demo' | 'upload' | 'link' | 'point320', storedAt }; store "meta": { key: 'demo',
// value: the signature of the demo archive the files came from }, and key 'links': { absolute url: { size, etag, modified, paths } } for ?data= links.
//
// A mod's own program code (C8b): <mod>/game.wasm is kept only for a mod's folder (never baseq2, ctf, xatrix or rogue,
// whose modules are this site's), with a folder name the game can use ([a-z0-9_], at most 32), if it is a WebAssembly
// game module of at most 8 MB (Q2Data.MAX_MODULE) that imports only the game ABI; its SHA-256 is kept with it. The page
// asks before it first runs (web/mods.js), and the engine runs it only then (src/backends/unix/system.c). Native
// libraries (.so, .dll, .dylib) and any other program file are never kept.
(function () {
  'use strict';

  var DB_NAME = 'yq2-data';
  var PAKS = window.Q2_PAKS || [];
  var GAME_DIRS = window.Q2_GAME_DIRS || { baseq2: 'Quake II' };
  // own properties only: a folder called constructor or __proto__ is not a game directory
  function own(o, k) { return Object.prototype.hasOwnProperty.call(o, k); }
  var MAX_UNPACKED = 2 * 1024 * 1024 * 1024;   // what one pick may unpack to in all: more is refused, not tried
  var P320 = window.Q2_POINT320 || { paks: [] };

  function DataError(kind, message, extra) {
    var e = new Error(message);
    e.name = 'DataError';
    e.kind = kind;
    if (extra) { Object.keys(extra).forEach(function (k) { e[k] = extra[k]; }); }
    return e;
  }
  function mb(n) { return n < 104858 ? Math.max(1, Math.round(n / 1024)) + ' KB' : (n / 1048576).toFixed(n < 10485760 ? 2 : 1) + ' MB'; }
  function fmt(n) { return Number(n).toLocaleString('en-US'); }
  function describe(e) { return (e && (e.message || e.name)) ? (e.message || e.name) : String(e); }
  function noop() {}

  // ---- SHA-256 -----------------------------------------------------------------------------------------
  // crypto.subtle exists only in a secure context (https, localhost); over plain http from a LAN address there is none,
  // so there is a JavaScript version too (adapted from doomlegacy-browser web/data.js).
  var K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2]);
  function compress(h, w, buf, off) {
    var i, a, b, c, d, e, f, g, hh, t1, t2, x, y;
    for (i = 0; i < 16; i++, off += 4) { w[i] = (buf[off] << 24) | (buf[off + 1] << 16) | (buf[off + 2] << 8) | buf[off + 3]; }
    for (; i < 64; i++) {
      x = w[i - 15]; y = w[i - 2];
      w[i] = (w[i - 16] + (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) + w[i - 7] +
              (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10))) | 0;
    }
    a = h[0]; b = h[1]; c = h[2]; d = h[3]; e = h[4]; f = h[5]; g = h[6]; hh = h[7];
    for (i = 0; i < 64; i++) {
      t1 = (hh + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    h[4] = (h[4] + e) | 0; h[5] = (h[5] + f) | 0; h[6] = (h[6] + g) | 0; h[7] = (h[7] + hh) | 0;
  }
  function sha256js(bytes) {
    var h = new Int32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    var w = new Int32Array(64);
    var n = bytes.length, full = n - (n % 64), i;
    for (i = 0; i < full; i += 64) { compress(h, w, bytes, i); }
    var tail = new Uint8Array(n - full + 9 <= 64 ? 64 : 128);
    tail.set(bytes.subarray(full));
    tail[n - full] = 0x80;
    var end = tail.length;
    var lo = (n << 3) >>> 0, hi = Math.floor(n / 536870912);       // the length in bits, 64 bits
    tail[end - 8] = (hi >>> 24) & 255; tail[end - 7] = (hi >>> 16) & 255; tail[end - 6] = (hi >>> 8) & 255; tail[end - 5] = hi & 255;
    tail[end - 4] = (lo >>> 24) & 255; tail[end - 3] = (lo >>> 16) & 255; tail[end - 2] = (lo >>> 8) & 255; tail[end - 1] = lo & 255;
    for (i = 0; i < end; i += 64) { compress(h, w, tail, i); }
    var out = '';
    for (i = 0; i < 8; i++) { out += ('00000000' + (h[i] >>> 0).toString(16)).slice(-8); }
    return out;
  }
  function toHex(buf) {
    var b = new Uint8Array(buf), s = '';
    for (var i = 0; i < b.length; i++) { s += (b[i] < 16 ? '0' : '') + b[i].toString(16); }
    return s;
  }
  // Resolves the SHA-256 as 64 lower case hex digits.
  function sha256(bytes, forceJs) {
    if (!forceJs && window.crypto && crypto.subtle && crypto.subtle.digest) {
      return crypto.subtle.digest('SHA-256', bytes).then(toHex);
    }
    return new Promise(function (resolve) { setTimeout(function () { resolve(sha256js(bytes)); }, 0); });
  }

  // MD5, for the retail paks that doc/020_installation.md lists by their MD5 only (no SHA-256 is documented). Not a
  // security check: the page uses it to say which game a file is. Returns 32 lower case hex digits.
  var MD5_S = [7, 12, 17, 22, 5, 9, 14, 20, 4, 11, 16, 23, 6, 10, 15, 21];
  var MD5_K = (function () { var k = new Int32Array(64); for (var i = 0; i < 64; i++) { k[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) | 0; } return k; })();
  function md5(bytes) {
    var n = bytes.length, full = n - (n % 64), h = new Int32Array([0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476]);
    var m = new Int32Array(16), i;
    function block(buf, off) {
      var a = h[0], b = h[1], c = h[2], d = h[3], j, f, g, t, sh;
      for (j = 0; j < 16; j++) { m[j] = buf[off + j * 4] | (buf[off + j * 4 + 1] << 8) | (buf[off + j * 4 + 2] << 16) | (buf[off + j * 4 + 3] << 24); }
      for (j = 0; j < 64; j++) {
        if (j < 16) { f = (b & c) | (~b & d); g = j; }
        else if (j < 32) { f = (d & b) | (~d & c); g = (5 * j + 1) & 15; }
        else if (j < 48) { f = b ^ c ^ d; g = (3 * j + 5) & 15; }
        else { f = c ^ (b | ~d); g = (7 * j) & 15; }
        t = (a + f + MD5_K[j] + m[g]) | 0; sh = MD5_S[(j >> 4) * 4 + (j & 3)];
        a = d; d = c; c = b; b = (b + ((t << sh) | (t >>> (32 - sh)))) | 0;
      }
      h[0] = (h[0] + a) | 0; h[1] = (h[1] + b) | 0; h[2] = (h[2] + c) | 0; h[3] = (h[3] + d) | 0;
    }
    for (i = 0; i < full; i += 64) { block(bytes, i); }
    var tail = new Uint8Array(n - full + 9 <= 64 ? 64 : 128);
    tail.set(bytes.subarray(full));
    tail[n - full] = 0x80;
    var lo = (n * 8) >>> 0, hi = Math.floor(n / 536870912);
    var e = tail.length;
    tail[e - 8] = lo & 255; tail[e - 7] = (lo >>> 8) & 255; tail[e - 6] = (lo >>> 16) & 255; tail[e - 5] = (lo >>> 24) & 255;
    tail[e - 4] = hi & 255; tail[e - 3] = (hi >>> 8) & 255; tail[e - 2] = (hi >>> 16) & 255; tail[e - 1] = (hi >>> 24) & 255;
    for (i = 0; i < e; i += 64) { block(tail, i); }
    var out = '';
    for (i = 0; i < 16; i++) { var v = (h[i >> 2] >>> (8 * (i & 3))) & 255; out += (v < 16 ? '0' : '') + v.toString(16); }
    return out;
  }

  var CRC_TABLE = (function () {
    var t = new Uint32Array(256);
    for (var n = 0; n < 256; n++) { var c = n; for (var k = 0; k < 8; k++) { c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1); } t[n] = c >>> 0; }
    return t;
  })();
  function crc32(bytes) {
    var c = 0xffffffff;
    for (var i = 0; i < bytes.length; i++) { c = CRC_TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8); }
    return (c ^ 0xffffffff) >>> 0;
  }

  // ---- Zip (the demo and the 3.20 .exe are self-extracting zip archives) --------------------------------------
  // A zip's central directory is at its end, found from the end record; a self-extracting archive has a program in
  // front, so offsets are corrected by where the directory really is.

  function u16(dv, o) { return dv.getUint16(o, true); }
  function u32(dv, o) { return dv.getUint32(o, true); }
  function ascii(bytes, at, len) { var s = ''; for (var i = 0; i < len; i++) { s += String.fromCharCode(bytes[at + i]); } return s; }

  // The entries of a zip held in bytes: [{ name, method, csize, usize, crc, offset }] (directories left out), or throws a
  // DataError 'nozip'.
  function zipEntries(bytes, what) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var size = bytes.length, e = -1;
    for (var i = size - 22; i >= Math.max(0, size - 65557); i--) { if (u32(dv, i) === 0x06054b50) { e = i; break; } }
    if (e < 0) { throw DataError('nozip', what + ' is not a zip archive (no end-of-archive record). It may be cut off.'); }
    var count = u16(dv, e + 10), cdLen = u32(dv, e + 12), cdAt = u32(dv, e + 16);
    if (count === 0xffff || cdAt === 0xffffffff) { throw DataError('nozip', what + ' is a zip64 archive, which this page cannot read.'); }
    var delta = e - cdLen - cdAt;                      // the program in front of a self-extracting archive
    if (delta < 0 || e - cdLen < 0) { throw DataError('nozip', what + ' is damaged: its directory does not lie inside the file. It may be cut off.'); }
    var at = e - cdLen, out = [];
    for (var n = 0; n < count; n++) {
      if (at + 46 > e || u32(dv, at) !== 0x02014b50) { throw DataError('nozip', what + ' is damaged: its directory is cut off.'); }
      var nameLen = u16(dv, at + 28), more = u16(dv, at + 30) + u16(dv, at + 32);
      var name = ascii(bytes, at + 46, nameLen).replace(/\\/g, '/');
      if (name.charAt(name.length - 1) !== '/') {
        out.push({ name: name, method: u16(dv, at + 10), crc: u32(dv, at + 16), csize: u32(dv, at + 20), usize: u32(dv, at + 24), offset: u32(dv, at + 42) + delta });
      }
      at += 46 + nameLen + more;
    }
    return out;
  }
  // limit: the most bytes the entry may unpack to (its size in the directory); a stream that goes past it is cut off, so a
  // small archive cannot make the page fill its memory
  function inflateRaw(data, limit) {
    if (typeof DecompressionStream !== 'function') {
      return Promise.reject(DataError('nozip', 'This browser cannot unpack zip files (no DecompressionStream). Use a current Chrome, Edge, Firefox or Safari.'));
    }
    var reader = new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw')).getReader();
    var chunks = [], got = 0;
    return (function pump() {
      return reader.read().then(function (r) {
        if (r.done) { return; }
        chunks.push(r.value); got += r.value.length;
        if (limit !== undefined && got > limit) {
          reader.cancel().catch(function () {});
          throw DataError('corrupt', 'A file in the archive unpacks to more than the ' + fmt(limit) + ' bytes it says it has, so the archive is damaged or not what it seems.');
        }
        return pump();
      });
    })().then(function () {
      var out = new Uint8Array(got), at = 0;
      chunks.forEach(function (c) { out.set(c, at); at += c.length; });
      return out;
    });
  }
  // The bytes of one entry, checked against the size and CRC-32 the directory gives.
  function extract(bytes, en, what) {
    var dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    var o = en.offset;
    if (o < 0 || o + 30 > bytes.length || u32(dv, o) !== 0x04034b50) { return Promise.reject(DataError('corrupt', what + ': ' + en.name + ' is damaged (its place in the archive is wrong).')); }
    var at = o + 30 + u16(dv, o + 26) + u16(dv, o + 28);
    if (at + en.csize > bytes.length) { return Promise.reject(DataError('truncated', what + ': ' + en.name + ' is cut off.')); }
    var raw = bytes.subarray(at, at + en.csize);
    var got = en.method === 0 ? Promise.resolve(raw) : en.method === 8 ? inflateRaw(raw, en.usize) :
      Promise.reject(DataError('nozip', what + ': ' + en.name + ' is packed in a way this page cannot read (method ' + en.method + ').'));
    return got.then(function (out) {
      if (out.length !== en.usize) { throw DataError('corrupt', what + ': ' + en.name + ' unpacked to ' + fmt(out.length) + ' bytes, not the ' + fmt(en.usize) + ' it should have.'); }
      if (crc32(out) !== en.crc) { throw DataError('corrupt', what + ': ' + en.name + ' is damaged (its checksum is wrong).'); }
      return out;
    }, function (e) {
      if (e && e.name === 'DataError') { throw e; }
      throw DataError('corrupt', what + ': ' + en.name + ' is damaged and cannot be unpacked (' + describe(e) + ').');
    });
  }

  // ---- Paks ------------------------------------------------------------------------------------------------

  // Looks at a .pak: "PACK", the directory's offset and length, 64 bytes an entry (src/common/header/files.h). Returns
  // { ok: true, files, names (lower case) } or { ok: false, why }.
  function inspectPak(b) {
    var size = b.length;
    if (size < 12) { return { ok: false, why: 'it is only ' + fmt(size) + ' bytes long' }; }
    if (ascii(b, 0, 4) !== 'PACK') { return { ok: false, why: 'it does not start with "PACK", so it is not a Quake II pak file' }; }
    var dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
    var at = dv.getInt32(4, true), len = dv.getInt32(8, true);
    if (at < 12 || len <= 0 || len % 64 || at + len > size) {
      return { ok: false, why: 'its directory (at byte ' + fmt(at) + ', ' + fmt(len) + ' bytes) does not lie inside the file, so the file is cut off or damaged' };
    }
    var names = {}, n = len / 64;
    for (var i = 0; i < n; i++) {
      var o = at + i * 64, pos = dv.getInt32(o + 56, true), flen = dv.getInt32(o + 60, true);
      if (pos < 12 || flen < 0 || pos + flen > size) { return { ok: false, why: 'file ' + (i + 1) + ' of its ' + fmt(n) + ' lies outside the pak, so it is cut off or damaged' }; }
      var s = '';
      for (var k = 0; k < 56 && b[o + k]; k++) { s += String.fromCharCode(b[o + k]); }
      names[s.toLowerCase()] = 1;
    }
    return { ok: true, files: n, names: names };
  }

  // The table's entry for a pak by its SHA-256 (with its size) or, where none is documented, its MD5.
  function known(size, sha, md5hex) {
    for (var i = 0; i < PAKS.length; i++) { if (PAKS[i].sha256 && sha && PAKS[i].sha256 === sha && PAKS[i].size === size) { return PAKS[i]; } }
    for (var j = 0; j < PAKS.length; j++) { if (md5hex && PAKS[j].md5 === md5hex && (PAKS[j].size === null || PAKS[j].size === size)) { return PAKS[j]; } }
    return null;
  }
  // What game a pak is for by what is in it: Capture the Flag, The Reckoning, Ground Zero, or the base game (its colormap).
  // names: the lower case file names inspectPak found. null: nothing known (a mod's pak, say).
  // The map names are the ones the addons' own sources name (C8, checked against the pinned sources, see PLAN.md):
  // ctf: q2ctf1 (g_ctf.c's warp_list); xatrix: xintell (stuff/mapfixes/xintell.ent), xware, xsewer1, xcompnd2 and xship
  // (g_spawn.c, g_phys.c, player/client.c); rogue: rmine1, rbase1 (stuff/mapfixes/*.ent) and rhangar1 (named by
  // rhangar2.ent).
  var CONTENT = [
    ['ctf', ['maps/q2ctf1.bsp']],
    ['xatrix', ['maps/xintell.bsp', 'maps/xware.bsp', 'maps/xsewer1.bsp', 'maps/xcompnd2.bsp', 'maps/xship.bsp']],
    ['rogue', ['maps/rmine1.bsp', 'maps/rbase1.bsp', 'maps/rhangar1.bsp']],
    ['baseq2', ['pics/colormap.pcx']]
  ];
  function gameByContent(names) {
    for (var i = 0; i < CONTENT.length; i++) {
      if (CONTENT[i][1].some(function (n) { return names[n]; })) { return CONTENT[i][0]; }
    }
    return null;
  }

  // ---- The store: IndexedDB, or memory when the browser has none ---------------------------------------------

  // Private windows of some browsers and blocked site data make IndexedDB fail: then the files live in this page only
  // (Q2Data.volatile is true; the page says they will not be kept).
  var storePromise = null;
  var volatileStore = false;
  function memoryStore() {
    var files = {}, meta = {};
    return {
      volatile: true,
      get: function (k) { return Promise.resolve(files[k]); },
      put: function (rec) { files[rec.key] = rec; return Promise.resolve(); },
      list: function () { return Promise.resolve(Object.keys(files).map(function (k) { return { path: k, size: files[k].size, source: files[k].source, storedAt: files[k].storedAt, sha256: files[k].sha256 }; })); },
      del: function (k) { delete files[k]; return Promise.resolve(); },
      getMeta: function (k) { return Promise.resolve(meta[k]); },
      putMeta: function (k, v) { meta[k] = { key: k, value: v }; return Promise.resolve(); },
      clear: function () { files = {}; meta = {}; return Promise.resolve(); }
    };
  }
  function run(db, store, mode, fn) {
    return new Promise(function (resolve, reject) {
      var tx, req, result;
      try {
        tx = db.transaction(store, mode);
        req = fn(tx.objectStore(store));
        if (req) { req.onsuccess = function () { result = req.result; }; }
      } catch (e) { reject(e); return; }
      tx.oncomplete = function () { resolve(result); };
      tx.onerror = function () { reject(tx.error || (req && req.error) || new Error('database error')); };
      tx.onabort = function () { reject(tx.error || new Error('database transaction aborted')); };
    });
  }
  function idbStore(db) {
    return {
      volatile: false,
      get: function (k) { return run(db, 'files', 'readonly', function (s) { return s.get(k); }); },
      put: function (rec) { return run(db, 'files', 'readwrite', function (s) { return s.put(rec); }); },
      list: function () {
        return new Promise(function (resolve, reject) {
          var out = [], tx = db.transaction('files', 'readonly'), req = tx.objectStore('files').openCursor();
          req.onsuccess = function () {
            var c = req.result;
            if (c) { out.push({ path: c.value.key, size: c.value.size, source: c.value.source, storedAt: c.value.storedAt, sha256: c.value.sha256 }); c.continue(); }
          };
          tx.oncomplete = function () { resolve(out); };
          tx.onerror = tx.onabort = function () { reject(tx.error || new Error('database error')); };
        });
      },
      del: function (k) { return run(db, 'files', 'readwrite', function (s) { return s.delete(k); }); },
      getMeta: function (k) { return run(db, 'meta', 'readonly', function (s) { return s.get(k); }); },
      putMeta: function (k, v) { return run(db, 'meta', 'readwrite', function (s) { return s.put({ key: k, value: v }); }); },
      clear: function () {
        return run(db, 'files', 'readwrite', function (s) { return s.clear(); }).then(function () { return run(db, 'meta', 'readwrite', function (s) { return s.clear(); }); });
      }
    };
  }
  function openStore(hooks) {
    if (storePromise) { return storePromise; }
    storePromise = new Promise(function (resolve) {
      var req;
      function fallback(why) { console.warn('IndexedDB is not usable, game data is kept in memory only:', why); volatileStore = true; resolve(memoryStore()); }
      try {
        if (hooks && hooks.idb === 'off') { throw new Error('IndexedDB is switched off (test)'); }
        if (!window.indexedDB) { throw new Error('IndexedDB is not available'); }
        req = window.indexedDB.open(DB_NAME, 1);
      } catch (e) { fallback(describe(e)); return; }
      req.onupgradeneeded = function () {
        var db = req.result;
        db.createObjectStore('files', { keyPath: 'key' });
        db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = function () { var db = req.result; db.onversionchange = function () { db.close(); storePromise = null; }; resolve(idbStore(db)); };
      req.onerror = function () { fallback(describe(req.error)); };
      req.onblocked = function () { fallback('the database is blocked by another tab'); };
    });
    return storePromise;
  }
  function isQuota(e) { return !!e && (e.name === 'QuotaExceededError' || /quota|storage.*full|no space/i.test(describe(e))); }

  function spaceNote() {
    if (!navigator.storage || !navigator.storage.estimate) { return Promise.resolve(''); }
    return navigator.storage.estimate().then(function (s) {
      return s && s.quota ? ' The browser lets this site keep ' + mb(s.quota) + ' and ' + mb(s.usage || 0) + ' of it is used.' : '';
    }, function () { return ''; });
  }
  function storageError(e, what) {
    if (isQuota(e)) {
      return spaceNote().then(function (note) {
        return DataError('quota', 'The browser has no room to keep ' + what + '.' + note + ' Free some space (or use "Forget my game data"), or allow this site to store more, and try again.');
      });
    }
    return Promise.resolve(DataError('storage', 'The browser would not keep ' + what + ' (' + describe(e) + '). The game can still be played this time; the files will have to be added again on the next visit.'));
  }

  function putRecord(path, bytes, source, hooks, extra) {
    return openStore(hooks).then(function (st) {
      // Test hook (?test=1&idb=quota): fail the way a full disk does. tests/web/data.js also fills the quota for real.
      if (hooks && hooks.idb === 'quota' && bytes.length > 100000) { return Promise.reject(new DOMException('simulated: the browser has no space left for this site', 'QuotaExceededError')); }
      var buf = bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer;
      return st.put(Object.assign({ key: path, bytes: buf, size: bytes.length, source: source, storedAt: Date.now() }, extra || {}));
    });
  }
  function getRecord(path, hooks) { return openStore(hooks).then(function (st) { return st.get(path); }); }
  function getMeta(key, hooks) { return openStore(hooks).then(function (st) { return st.getMeta(key); }); }
  function putMeta(key, value, hooks) { return openStore(hooks).then(function (st) { return st.putMeta(key, value); }); }

  // What is kept: [{ path, size, source, storedAt }] sorted by path.
  function list(hooks) {
    return openStore(hooks).then(function (st) { return st.list(); }).then(function (out) {
      return out.sort(function (a, b) { return a.path < b.path ? -1 : 1; });
    });
  }
  // Removes every kept file of one game directory (a mod: its program code, paks and files). Resolves the paths removed.
  function removeDir(dir, hooks) {
    dir = String(dir || '');
    if (!MOD_DIR.test(dir) || own(GAME_DIRS, dir)) { return Promise.reject(DataError('refused', 'Only a mod\'s folder can be removed this way.')); }
    return list(hooks).then(function (files) {
      var gone = files.filter(function (f) { return f.path.indexOf(dir + '/') === 0; }).map(function (f) { return f.path; });
      return openStore(hooks).then(function (st) {
        return gone.reduce(function (p, k) { return p.then(function () { delete written[k]; return st.del(k); }); }, Promise.resolve());
      }).then(function () { return gone; });
    });
  }
  function forgetAll(hooks) {
    written = {};
    return openStore(hooks).then(function (st) { return st.clear(); });
  }
  function askPersistent() {
    if (!navigator.storage || !navigator.storage.persist) { return Promise.resolve(false); }
    return navigator.storage.persist().then(function (g) { return !!g; }, function () { return false; });
  }

  // ---- The demo --------------------------------------------------------------------------------------------

  // The body of a response, with progress. limit (optional): more bytes than that is refused ('toobig') as soon as it is
  // known, from content-length or while it arrives.
  function readBody(resp, progress, what, limit) {
    var total = +resp.headers.get('content-length') || 0;
    if (limit != null && total > limit) { throw DataError('toobig', what + ' is ' + mb(total) + ', more than this page takes (' + mb(limit) + ').'); }
    if (!resp.body || !resp.body.getReader) {
      return resp.arrayBuffer().then(function (b) {
        if (limit != null && b.byteLength > limit) { throw DataError('toobig', what + ' is ' + mb(b.byteLength) + ', more than this page takes (' + mb(limit) + ').'); }
        return new Uint8Array(b);
      });
    }
    var reader = resp.body.getReader(), chunks = [], got = 0;
    function pump() {
      return reader.read().then(function (r) {
        if (r.done) { return; }
        chunks.push(r.value); got += r.value.length;
        if (limit != null && got > limit) { reader.cancel().catch(noop); throw DataError('toobig', what + ' is more than this page takes (' + mb(limit) + ').'); }
        progress({ phase: 'download', done: got, total: total, text: what + ': ' + mb(got) + (total ? ' of ' + mb(total) : '') });
        return pump();
      });
    }
    return pump().then(function () {
      if (total && got !== total) { throw DataError('truncated', what + ' stopped arriving: ' + fmt(got) + ' of ' + fmt(total) + ' bytes came. Check the connection and try again.'); }
      var out = new Uint8Array(got), at = 0;
      chunks.forEach(function (c) { out.set(c, at); at += c.length; });
      return out;
    });
  }

  function fetchBytes(url, progress, what) {
    return fetch(url, { cache: 'no-store' }).then(function (resp) {
      if (!resp.ok) { throw DataError('http', what + ' could not be downloaded: ' + url + ' answered ' + resp.status + (resp.statusText ? ' ' + resp.statusText : '') + '.', { status: resp.status }); }
      return readBody(resp, progress, what);
    }, function (e) {
      if (e && e.name === 'DataError') { throw e; }
      throw DataError('network', what + ' could not be downloaded (' + describe(e) + '). Check the connection and try again.');
    }).catch(function (e) {
      if (e && e.name === 'DataError') { throw e; }
      throw DataError('network', what + ' stopped arriving (' + describe(e) + '). Check the connection and try again.');
    });
  }

  // Checks bytes against a declared { size, sha256 }: the size first (a short file is cut off), then the SHA-256.
  function checkDeclared(bytes, declared, what) {
    var size = bytes.length;
    // fail closed: a config.js that does not give both the size and the SHA-256 gets nothing through
    if (!declared || !(declared.size > 0) || !/^[0-9a-f]{64}$/i.test(String(declared.sha256 || ''))) {
      return Promise.reject(DataError('config', what + ' cannot be used: this site\'s config.js does not give the size and the SHA-256 the file must have, so the page cannot check it. The site\'s owner needs to fix config.js.'));
    }
    if (declared.size && size < declared.size) {
      return Promise.reject(DataError('truncated', what + ' is incomplete: only ' + fmt(size) + ' of the ' + fmt(declared.size) + ' bytes it should have. The download looks cut off.', { size: size }));
    }
    if (declared.size && size !== declared.size) {
      return Promise.reject(DataError('size', what + ' is not the file this page expects: it is ' + fmt(size) + ' bytes, and should be ' + fmt(declared.size) + '.', { size: size }));
    }
    return sha256(bytes).then(function (hex) {
      if (declared.sha256 && hex !== String(declared.sha256).toLowerCase()) {
        throw DataError('corrupt', what + ' is damaged, or is not the file this page expects: its SHA-256 is ' + hex + ', not ' + String(declared.sha256).toLowerCase() + '.', { size: size, sha256: hex });
      }
      return hex;
    });
  }

  function demoSignature(d) { return [d.url, d.size, String(d.sha256 || '').toLowerCase()].join('|'); }
  var DEMO_ROOT = /^(?:[^/]+\/)*?(?:Install\/Data\/)?(baseq2\/(?:pak0\.pak|players\/.+))$/i;

  // The kept copy of the demo is good if baseq2/pak0.pak and license.txt are there, from this archive (same url, size, hash).
  function demoCached(d, hooks) {
    return getMeta('demo', hooks).then(function (m) {
      if (!m || m.value !== demoSignature(d)) { return false; }
      return Promise.all([getRecord('baseq2/pak0.pak', hooks), getRecord('license.txt', hooks)]).then(function (r) {
        return !!(r[0] && r[0].source === 'demo' && r[1]);
      });
    });
  }

  // cfg: config.js's data.demo { url, size, sha256 }. Resolves { fromCache, files } or rejects with a DataError.
  function loadDemo(cfg, hooks, progress) {
    progress = progress || noop;
    var what = 'The Quake II demo';
    // fail closed, before anything is downloaded
    if (!(cfg && cfg.size > 0) || !/^[0-9a-f]{64}$/i.test(String(cfg.sha256 || ''))) {
      return checkDeclared(new Uint8Array(0), cfg, what);
    }
    return getRecord('baseq2/pak0.pak', hooks).then(function (own) {
      // the player's own pak0.pak (an upload) stays: the demo is not fetched over it
      if (own && own.source !== 'demo') { return { fromCache: true, own: true }; }
      return demoCached(cfg, hooks).then(function (ok) { return ok ? { fromCache: true } : fetchDemo(); });
    });
    function fetchDemo() {
      return fetchBytes(cfg.url, progress, what).then(function (archive) { return fromArchive(archive, cfg, hooks, progress); });
    }
  }

  // The demo archive's bytes (downloaded, or the player's copy of q2-314-demo-x86.exe dropped on the page): checked against
  // cfg { size, sha256 }, read, and its pak0.pak, players/ and license.txt kept.
  function fromArchive(archive, cfg, hooks, progress) {
    var what = 'The Quake II demo';
    progress = progress || noop;
    return Promise.resolve().then(function () {
      progress({ phase: 'check', text: 'Checking the demo...' });
      return checkDeclared(archive, cfg, what);
    }).then(function () {
      return getRecord('baseq2/pak0.pak', hooks);
    }).then(function (have) {
      if (have && have.source !== 'demo') {
        throw DataError('refused', 'Your own pak0.pak is already stored here, and the demo would replace it. Use "Forget my game data" first if you want the demo instead.');
      }
      progress({ phase: 'unpack', text: 'Unpacking the demo...' });
      var entries = zipEntries(archive, what), todo = [];
      entries.forEach(function (en) {
        var m = DEMO_ROOT.exec(en.name);
        if (m) { todo.push({ en: en, path: m[1].toLowerCase() }); }
        else if (/^license\.txt$/i.test(en.name)) { todo.push({ en: en, path: 'license.txt' }); }
      });
      if (!todo.some(function (t) { return t.path === 'baseq2/pak0.pak'; })) { throw DataError('nozip', what + ' has no baseq2/pak0.pak in it: this is not the demo archive.'); }
      return todo.reduce(function (p, t, i) {
        return p.then(function () {
          progress({ phase: 'unpack', done: i, total: todo.length, text: 'Unpacking the demo: ' + t.path });
          return extract(archive, t.en, what).then(function (bytes) {
            if (t.path === 'baseq2/pak0.pak') {
              var chk = inspectPak(bytes);
              if (!chk.ok) { throw DataError('corrupt', what + ' has a damaged baseq2/pak0.pak: ' + chk.why + '.'); }
            }
            return putRecord(t.path, bytes, 'demo', hooks).catch(function (e) {
              return storageError(e, 'the Quake II demo').then(function (err) { throw err; });
            });
          });
        });
      }, Promise.resolve()).then(function () { return putMeta('demo', demoSignature(cfg), hooks); }).then(function () { return { fromCache: false }; });
    });
  }

  // ---- The player's own files ------------------------------------------------------------------------------

  var GAME_SUB = { players: 1, video: 1, music: 1 };
  var PAK_EXT = /\.(pak|pk3|pkz|pk2)$/i;
  var NAME_OK = /^[a-z0-9_.+ -]+$/;                   // the names the game's file system can use
  // A mod with its own program code: its folder is the game directory "game <dir>" names (web/lobby.js takes the same).
  var MOD_DIR = /^[a-z0-9_]{1,32}$/;
  var MAX_MODULE = 8 * 1024 * 1024;                   // as the engine's (Chromium compiles at most 8 MB synchronously)
  // Program files of any kind: never kept (a desktop game library, an installer, a script); game.wasm has its own rule.
  var PROGRAM = /\.(wasm|so|dll|dylib|exe|com|bat|cmd|sh|js|mjs|html?|jar|app|msi|scr)$|\.so\.[0-9]/i;
  var NATIVE = /^game[a-z0-9_]*\.(so|dll|dylib)$/i;      // a desktop game module (game.so, gamex86.dll, ...)
  // A mod's loose files that are kept beside its program code: what the game loads from these folders, by extension.
  var MOD_CONTENT = { maps: 1, models: 1, sound: 1, pics: 1, textures: 1, env: 1, sprites: 1, players: 1 };
  var CONTENT_EXT = /\.(bsp|md2|sp2|wal|pcx|tga|png|jpg|wav|ogg)$/i;

  // Whether a path has a game directory (baseq2, ctf, xatrix, rogue) as a folder in it.
  function hasGameDir(rel) {
    var parts = String(rel).replace(/\\/g, '/').split('/').filter(Boolean).map(function (p) { return p.toLowerCase(); });
    for (var i = 0; i < parts.length - 1; i++) { if (own(GAME_DIRS, parts[i])) { return true; } }
    return false;
  }

  // Where a file of the player's goes, from its path in the folder or zip it came from: { path } or { skip: why } or
  // { skip, problem: text } (a refusal worth telling the player).
  // A game directory in the path (baseq2, ctf, xatrix, rogue) says which game; a pak in some other folder of a pick that
  // has game directories is a mod's (action/pak0.pak stays action/pak0.pak), and so is one in a folder that holds a mod's
  // own program code (modDirs: mymod/game.wasm makes mymod/pak0.pak a mod's pak). A pak without any folder, or in a folder
  // of any name when the pick has neither, is "bare": addFiles says what game it is from its hash or content.
  // Kept: paks, players/, video/ and music/, a mod's game.wasm (see the top) and the loose files of such a mod in the
  // folders the game loads from (maps/, models/, ...). Not the game's own program files, maps.lst and so on.
  // pickHasGameDir: whether any file of the pick has a game directory in its path (see hasGameDir).
  function targetFor(rel, pickHasGameDir, modDirs) {
    var parts = String(rel).replace(/\\/g, '/').split('/').filter(Boolean).map(function (p) { return p.toLowerCase(); });
    if (!parts.length || parts.some(function (p) { return p === '..' || p === '.'; })) { return { skip: 'a bad path' }; }
    modDirs = modDirs || {};
    var gi = -1;
    for (var i = 0; i < parts.length - 1; i++) { if (own(GAME_DIRS, parts[i])) { gi = i; break; } }
    var last = parts[parts.length - 1];
    var shown = parts.slice(-2).join('/');
    if (last === 'game.wasm') { return moduleTarget(parts, gi, shown); }
    if (PROGRAM.test(last)) {
      // a desktop game module in a mod's folder deserves a word; anything else of the kind is simply not game data
      if (NATIVE.test(last) && parts.length >= 2 && gi < 0) {
        return { skip: 'a program', problem: shown + ' was not kept: it is program code for a desktop computer. This page runs only a mod\'s game.wasm, made for the browser.' };
      }
      return { skip: 'a program' };
    }
    if (PAK_EXT.test(last)) {
      if (!NAME_OK.test(last)) { return { skip: 'a name the game cannot use' }; }
      if (gi >= 0) {
        var rest = parts.slice(gi + 1);
        if (rest.length !== 1) { return { skip: 'not Quake II data' }; }        // a pak in a folder below the game directory
        return { dir: parts[gi], path: parts[gi] + '/' + last, pak: true };
      }
      if ((pickHasGameDir || own(modDirs, parts[parts.length - 2])) && parts.length >= 2) {
        var mod = parts[parts.length - 2];                                       // a mod's folder beside baseq2
        if (!NAME_OK.test(mod) || mod.charAt(0) === '.' || own(GAME_SUB, mod)) { return { skip: 'a name the game cannot use' }; }
        return { dir: mod, path: mod + '/' + last, pak: true, mod: true };
      }
      return { dir: '', path: last, pak: true, bare: true };
    }
    // a mod with its own code: its loose files in the folders the game loads from
    if (gi < 0) {
      for (var m = 0; m < parts.length - 2; m++) {
        if (own(modDirs, parts[m]) && own(MOD_CONTENT, parts[m + 1])) {
          var inMod = parts.slice(m + 1);
          if (!CONTENT_EXT.test(last) || inMod.some(function (p) { return !NAME_OK.test(p) || p.charAt(0) === '.'; })) { return { skip: 'not Quake II data' }; }
          return { dir: parts[m], path: parts[m] + '/' + inMod.join('/'), pak: false, mod: true };
        }
      }
    }
    var dir = gi >= 0 ? parts[gi] : '', rest2 = gi >= 0 ? parts.slice(gi + 1) : parts;
    if (rest2.length === 1) { return { skip: 'not Quake II data' }; }
    var si = -1;
    for (var k = 0; k < rest2.length - 1; k++) { if (own(GAME_SUB, rest2[k])) { si = k; break; } }
    if (si >= 0 && (gi >= 0 || si <= 1)) {
      var sub = rest2.slice(si);
      if (sub[0] === 'music' && !/\.(ogg|wav)$/i.test(sub[sub.length - 1])) { return { skip: 'not music' }; }
      if (sub.some(function (p) { return !NAME_OK.test(p); })) { return { skip: 'a name the game cannot use' }; }
      return { dir: dir, path: (dir || 'baseq2') + '/' + sub.join('/'), pak: false };
    }
    return { skip: 'not Quake II data' };
  }

  // Where a game.wasm goes: into its mod's folder (the folder it is in), never an official game's, never bare.
  function moduleTarget(parts, gi, shown) {
    var why;
    if (parts.length < 2) {
      why = 'game.wasm was not kept: a mod\'s program code must be in the mod\'s own folder (named like the mod, such as mymod/game.wasm). Pick or drop that folder, or a zip with the folder in it.';
    } else if (gi >= 0 || own(GAME_DIRS, parts[parts.length - 2])) {
      why = shown + ' was not kept: the game modules of Quake II and its addons (baseq2, ctf, xatrix, rogue) are this site\'s own and cannot be replaced. A mod\'s game.wasm goes into the mod\'s own folder.';
    } else if (!MOD_DIR.test(parts[parts.length - 2])) {
      why = shown + ' was not kept: a mod\'s folder name may have only letters, digits and _ (at most 32), as the game names its game directories.';
    }
    if (why) { return { skip: 'a program', problem: why }; }
    var dir = parts[parts.length - 2];
    return { dir: dir, path: dir + '/game.wasm', module: true, mod: true };
  }

  // The folders of a pick that hold a mod's own program code (dir/game.wasm, a folder name a mod can have).
  function modDirsOf(items) {
    var out = {};
    items.forEach(function (it) {
      var parts = String(it.rel).replace(/\\/g, '/').split('/').filter(Boolean).map(function (p) { return p.toLowerCase(); });
      var t = parts.length >= 2 && parts[parts.length - 1] === 'game.wasm' ? moduleTarget(parts, hasGameDir(it.rel) ? 0 : -1, '') : null;
      if (t && !t.skip) { out[t.dir] = true; }
    });
    return out;
  }

  // What a game module's dylink.0 section asks of Emscripten's loader, read as the loader reads it from the file (its
  // first section): '' if nothing but the module itself, else why not. A "needed" library or a "runtime path" would
  // make the loader load more files (a map, a download) as program code with no check at all, so those, and parts this
  // check does not know, are refused (src/backends/unix/system.c does the same before it loads one).
  function dylinkProblem(b) {
    var o = 9, end = b.length;
    function damaged() { throw new Error('damaged'); }
    function leb() {
      var r = 0, m = 1, x;
      do {
        if (o >= end || m > 0x800000000) { damaged(); }
        x = b[o++]; r += (x & 0x7f) * m; m *= 128;
      } while (x & 0x80);
      return r;
    }
    function str() {
      var n = leb(), t = '';
      if (o + n > end) { damaged(); }
      for (var i = 0; i < n && i < 80; i++) { var c = b[o + i]; t += c >= 32 && c < 127 ? String.fromCharCode(c) : '?'; }
      o += n;
      return t;
    }
    function list() {
      var out = [];
      for (var n = leb(); n > 0; n--) { out.push(str()); }
      return nameList(out, 4);
    }
    try {
      if (b.length < 10 || b[8] !== 0) { return 'its first section is not its dylink.0 section'; }
      var whole = leb();
      end = o + whole;
      if (end > b.length || str() !== 'dylink.0') { return 'its first section is not its dylink.0 section'; }
      while (o < end) {
        var type = b[o++], size = leb(), start = o, n;
        if (start + size > end) { damaged(); }
        if (type === 1) { leb(); leb(); leb(); leb(); }
        else if (type === 3) { for (n = leb(); n > 0; n--) { str(); leb(); } }
        else if (type === 4) { for (n = leb(); n > 0; n--) { str(); str(); leb(); } }
        else if (type === 6) { if (str() !== 'wasm32') { return 'it is built for another architecture'; } }
        else if (type === 2) { return 'it asks the loader to load other files with it (' + list() + ')'; }
        else if (type === 5) { return 'it tells the loader where to look for other files (' + list() + ')'; }
        else { return 'its dylink.0 section has a part this engine does not know (type ' + type + ')'; }
        if (o !== start + size) { damaged(); }
      }
    } catch (e) {
      return 'its dylink.0 section is damaged';
    }
    return '';
  }

  // Checks a mod's game.wasm before it is kept: its size, the WebAssembly header, that it is a game module (a side module
  // with GetGameAPI) and, when the game's engine has loaded (hooks.checkGame, Module.q2CheckGameModule), that it imports
  // only the game ABI. Resolves '' (fine) or the reason in words. The engine checks all of it again before it loads one.
  function checkModule(bytes, hooks, shown) {
    var no = shown + ' was not kept: ';
    if (bytes.length > MAX_MODULE) { return Promise.resolve(no + 'it is ' + mb(bytes.length) + ', and a game module may have at most ' + mb(MAX_MODULE) + ' (the most a browser compiles at once).'); }
    var head = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
    if (bytes.length < 8 || head.some(function (b, i) { return bytes[i] !== b; })) {
      return Promise.resolve(no + 'it is not a WebAssembly module (it does not start as one: version 1, "\\0asm").');
    }
    if (typeof WebAssembly === 'undefined' || !WebAssembly.compile) { return Promise.resolve(no + 'this browser has no WebAssembly.'); }
    return WebAssembly.compile(bytes).then(function (mod) {
      var sections = WebAssembly.Module.customSections(mod, 'dylink.0').length;
      if (!sections || WebAssembly.Module.exports(mod).every(function (e) { return e.name !== 'GetGameAPI'; })) {
        return no + 'it is WebAssembly, but not a Quake II game module for this engine (it has no GetGameAPI, or is not built as a side module).';
      }
      var dl = sections > 1 ? 'it has more than one dylink.0 section' : dylinkProblem(bytes);
      if (dl) { return no + 'it is not a game module this engine runs: ' + dl + '. A game module must be one file.'; }
      var r = hooks && typeof hooks.checkGame === 'function' ? hooks.checkGame(bytes) : null;
      if (r && r.problem === 'imports') {
        return no + 'its code needs ' + (r.missing.length === 1 ? 'a function' : r.missing.length + ' functions') + ' that this engine does not give game modules (' +
          nameList(r.missing, 4) + '), so it cannot run here.';
      }
      if (r && r.problem) { return no + 'it is not a game module this engine can load (' + (r.detail || r.problem) + ').'; }
      return '';
    }, function (e) { return no + 'it is damaged: the browser cannot compile it (' + describe(e) + ').'; });
  }

  // Items for addFiles: { rel (the path inside what was picked), size, read() -> Promise of Uint8Array }.
  // Turns a FileList (a folder pick has webkitRelativePath, plain files not) into items. A .zip is opened: its entries
  // become items. Returns Promise of { items, exes } (an .exe is the 3.20 point release, or the demo's installer).
  function collect(files, hooks, exeSizes) {
    var items = [], exes = [], chain = Promise.resolve();
    Array.prototype.forEach.call(files, function (f) {
      var rel = f.webkitRelativePath || f._rel || f.name;
      // an .exe picked by itself is the 3.20 point release or the demo's installer; one found in a folder (quake2.exe) is
      // only a program, unless it is exactly the size of one of those
      if (/\.exe$/i.test(f.name) && (rel.indexOf('/') < 0 || (exeSizes || []).indexOf(f.size) >= 0)) { exes.push(f); return; }
      if (/\.zip$/i.test(f.name)) {
        chain = chain.then(function () {
          return f.arrayBuffer().then(function (ab) {
            var bytes = new Uint8Array(ab), entries = zipEntries(bytes, f.name);
            entries.forEach(function (en) {
              items.push({ rel: en.name, size: en.usize, zip: f.name, read: function () { return extract(bytes, en, f.name); } });
            });
          });
        });
        return;
      }
      items.push({ rel: rel, size: f.size, read: function () { return f.arrayBuffer().then(function (b) { return new Uint8Array(b); }); } });
    });
    return chain.then(function () { return { items: items, exes: exes }; });
  }

  // Walks the entries of a drop (folders included): a FileList-like array of Files with _rel set.
  function filesOfDrop(dt) {
    var out = [];
    function walk(entry, prefix) {
      return new Promise(function (resolve) {
        if (entry.isFile) {
          entry.file(function (f) { f._rel = prefix + f.name; out.push(f); resolve(); }, function () { resolve(); });
        } else if (entry.isDirectory) {
          var reader = entry.createReader(), all = [];
          (function more() {
            reader.readEntries(function (batch) {
              if (!batch.length) { Promise.all(all.map(function (e) { return walk(e, prefix + entry.name + '/'); })).then(resolve); return; }
              all = all.concat(Array.prototype.slice.call(batch)); more();
            }, function () { resolve(); });
          })();
        } else { resolve(); }
      });
    }
    var items = dt.items ? Array.prototype.slice.call(dt.items) : [];
    var entries = items.map(function (it) { return it.webkitGetAsEntry ? it.webkitGetAsEntry() : null; }).filter(Boolean);
    if (!entries.length) { return Promise.resolve(Array.prototype.slice.call(dt.files || [])); }
    return Promise.all(entries.map(function (e) { return walk(e, ''); })).then(function () { return out; });
  }

  function pakGame(dir) { return own(GAME_DIRS, dir) ? GAME_DIRS[dir] : dir; }
  function nameList(a, max) { return a.slice(0, max || 3).join(', ') + (a.length > (max || 3) ? ' and ' + (a.length - (max || 3)) + ' more' : ''); }
  var BARE = 'a Quake II pak (not in this page\'s table of known files)';

  // Stores what in items is Quake II data. Resolves { stored: [{ path, size, what }], skipped (count), problems: [text] } or
  // rejects with a DataError (nothing stored for nopak0 / wrongfile / toobig).
  // undo (optional array): gets { path, prev } for every record written, prev being the record it replaced (or null).
  function addFiles(items, hooks, progress, source, undo) {
    progress = progress || noop;
    source = source || 'upload';
    var plan = [], skipped = 0, skippedNames = [], problems = [];
    var pickHasGameDir = items.some(function (it) { return hasGameDir(it.rel); });
    var modDirs = modDirsOf(items);
    items.forEach(function (it) {
      var t = targetFor(it.rel, pickHasGameDir, modDirs);
      if (t.skip && t.problem) { if (problems.indexOf(t.problem) < 0) { problems.push(t.problem); } return; }
      if (t.skip === 'a bad path') { var bp = it.rel + ' was skipped: a path with ".." in it (or a lone ".") is not used.'; if (problems.indexOf(bp) < 0) { problems.push(bp); } skipped++; return; }
      if (t.skip) { skipped++; if (skippedNames.length < 4) { skippedNames.push(it.rel.split('/').pop()); } return; }
      plan.push({ it: it, t: t });
    });
    // pak0 first, so that a full disk leaves the most useful file
    plan.sort(function (a, b) { return (/(^|\/)pak0\./.test(b.t.path) ? 1 : 0) - (/(^|\/)pak0\./.test(a.t.path) ? 1 : 0); });
    if (!plan.length && problems.length) { return Promise.reject(DataError('wrongfile', problems.join(' '))); }
    if (!plan.length) {
      return Promise.reject(DataError('wrongfile', 'None of these ' + (items.length === 1 ? 'is' : items.length + ' files is') + ' Quake II data' +
        (skippedNames.length ? ' (' + nameList(skippedNames) + ')' : '') + '. Pick the Quake II folder (or its baseq2 folder), the .pak files (pak0.pak is the one the game needs), or a .zip that holds them.'));
    }
    var total = plan.reduce(function (n, step) { return n + (step.it.size || 0); }, 0);
    if (total > MAX_UNPACKED) {
      return Promise.reject(DataError('toobig', 'These files add up to ' + mb(total) + ', more than this page unpacks in one go (' + mb(MAX_UNPACKED) + '). Pick only the baseq2 folder, or pak0.pak itself.'));
    }
    var stored = [];
    var seq = plan.reduce(function (p, step, i) {
      return p.then(function () {
        var it = step.it, t = step.t, base = it.rel.split('/').pop();
        progress({ phase: 'store', done: i, total: plan.length, text: 'Reading ' + t.path + ' (' + (i + 1) + ' of ' + plan.length + ')...' });
        return it.read().then(function (bytes) {
          var path = t.path, kind = 'file', hex = null, gate = Promise.resolve(true);
          if (t.module) {
            gate = checkModule(bytes, hooks, t.path).then(function (why) {
              if (why) { problems.push(why); return false; }
              return sha256(bytes).then(function (sha) { hex = sha; kind = 'the program code of the mod ' + t.dir + ' (SHA-256 ' + sha.slice(0, 12) + '...)'; return true; });
            });
          } else if (t.pak && /\.pak$/i.test(path)) {
            var chk = inspectPak(bytes);
            if (!chk.ok) { problems.push(base + ' is not a usable Quake II pak: ' + chk.why + '.'); return; }
            gate = sha256(bytes).then(function (sha) {
              hex = sha;
              // the MD5 only where the SHA-256 knows nothing and the pak could be a retail one: it takes a moment on a big file
              var k = known(bytes.length, sha) || (bytes.length >= 1048576 ? known(bytes.length, sha, md5(bytes)) : null);
              if (k) { path = k.path; kind = k.game; return true; }
              if (t.bare) {
                // a bare pak: the game it belongs to, from what is in it
                var game = gameByContent(chk.names);
                // only pak0.pak is the game's foundation: another bare pak (pak1.pak, pak2.pak) adds to baseq2 as it always did
                if (!game && !/^pak0\./i.test(base)) { game = 'baseq2'; }
                if (!game) {
                  problems.push(base + ' was not kept: it is not a Quake II pak this page knows, and it has no folder to say which game it is for. ' +
                    'If it belongs to a mod, put it in a folder named after the mod, next to baseq2.');
                  return false;
                }
                path = game + '/' + path;
                kind = BARE;
                if (path === 'baseq2/pak0.pak') {
                  // never replace what is kept (the demo, an earlier pick) without the player asking
                  return getRecord(path, hooks).then(function (have) {
                    if (have && have.source !== 'demo' && !(source === 'link' && have.source === 'link')) {
                      problems.push(base + ' was not kept: baseq2/pak0.pak is already stored (from ' + (have.source === 'point320' ? 'the 3.20 files' : have.source === 'link' ? 'a link' : 'your files') +
                        ') and this one is not a pak0.pak the page knows. Use "Forget my game data" first if you want to replace it.');
                      return false;
                    }
                    return true;
                  });
                }
              } else if (t.mod) {
                kind = 'a pak of the mod ' + t.dir;
              } else { kind = 'a pak in ' + pakGame(t.dir) + '\'s folder (not in this page\'s table of known files)'; }
              return true;
            });
          } else if (t.pak) {
            // .pk3 / .pkz / .pk2: a zip
            try { zipEntries(bytes, base); } catch (e) { problems.push(base + ' is not a usable pk3 file (a zip archive): it may be cut off or damaged.'); return; }
            if (t.bare) { path = 'baseq2/' + path; }
          }
          return gate.then(function (ok) {
            if (!ok) { return; }
            // lower case names: the game's data directory is case-sensitive, and installs differ in case
            path = path.replace(/^\/+/, '').toLowerCase();
            // a link never replaces what the player put there (an upload, the 3.20 files): the demo's and an earlier link's may go
            return (source === 'link' ? getRecord(path, hooks) : Promise.resolve(null)).then(function (have) {
              if (have && (have.source === 'upload' || have.source === 'point320')) {
                problems.push(path + ' was not kept: you already have a ' + path + ' stored (from ' + (have.source === 'point320' ? 'the 3.20 files' : 'your own files') +
                  '), and a link does not replace it. Use "Forget my game data" (or Remove, for a mod) first if you want the one from the link.');
                return;
              }
              if (undo) { undo.push({ path: path, prev: have || null }); }
              return putRecord(path, bytes, source, hooks, hex ? { sha256: hex } : null).then(function () {
                stored.push({ path: path, size: bytes.length, what: kind });
              });
            }).catch(function (e) {
              if (e && e.name === 'DataError') { throw e; }
              return storageError(e, 'these files (' + base + ' needs ' + mb(bytes.length) + ')').then(function (err) { err.stored = stored.slice(); throw err; });
            });
          });
        });
      });
    }, Promise.resolve());
    return seq.then(function () {
      if (!stored.length) { throw DataError('wrongfile', problems.join(' ') || 'No usable Quake II files were found.'); }
      return Promise.all([getRecord('baseq2/pak0.pak', hooks)]).then(function (r) {
        if (!r[0]) {
          throw DataError('nopak0', 'No pak0.pak was found. Quake II cannot start without it: it is in the baseq2 folder of the game (or of the demo). ' +
            'Pick the whole Quake II folder, or the baseq2 folder, or add pak0.pak itself.' + (stored.length ? ' (The other files you picked were kept.)' : ''), { stored: stored });
        }
        return { stored: stored, skipped: skipped, problems: problems };
      });
    });
  }

  // ---- The 3.20 point release ------------------------------------------------------------------------------

  // bytes: the whole .exe the player dropped. cfg: config.js's point320 { size, sha256 } (a test page may hand others,
  // page.js). The whole file is checked first (size, SHA-256), then the zip is read for pak1.pak, pak2.pak and ctf/pak0.pak
  // only, each checked against the size in Q2_POINT320 and the archive's CRC-32.
  function addPoint320(bytes, cfg, hooks, progress) {
    progress = progress || noop;
    var what = 'This file';
    var paks = cfg.paks || P320.paks;
    return getRecord('baseq2/pak0.pak', hooks).then(function (has) {
      if (!has) { throw DataError('nopak0', 'Add Quake II\'s pak0.pak first (the demo downloads by itself; or use your own files): the 3.20 files go with it.'); }
      progress({ phase: 'check', text: 'Checking the file...' });
      return checkDeclared(bytes, cfg, what).catch(function (e) {
        if (e && (e.kind === 'size' || e.kind === 'truncated' || e.kind === 'corrupt')) {
          var m = e.kind === 'size' ? 'This is not the 3.20 point release: it is ' + fmt(bytes.length) + ' bytes, and q2-3.20-x86-full-ctf.exe is ' + fmt(cfg.size) + '.'
            : e.kind === 'truncated' ? 'This looks like a download that stopped early: ' + fmt(bytes.length) + ' of the ' + fmt(cfg.size) + ' bytes of q2-3.20-x86-full-ctf.exe are here. Download it again.'
            : 'This is not the 3.20 point release, or it was damaged on the way: its SHA-256 is ' + e.sha256 + ', and q2-3.20-x86-full-ctf.exe has ' + String(cfg.sha256).toLowerCase() + '. Download it again from one of the links above.';
          throw DataError(e.kind, m, { size: e.size, sha256: e.sha256 });
        }
        throw e;
      });
    }).then(function () {
      var entries = zipEntries(bytes, 'The 3.20 file'), todo = [];
      paks.forEach(function (p) {
        var en = entries.filter(function (e) { return e.name.toLowerCase() === p.entry; })[0];
        if (!en) { throw DataError('nozip', 'The 3.20 file does not hold ' + p.entry + ', so it is not the point release this page expects.'); }
        if (en.usize !== p.size) { throw DataError('size', 'In the 3.20 file ' + p.entry + ' is ' + fmt(en.usize) + ' bytes, not the ' + fmt(p.size) + ' it should be.'); }
        todo.push({ en: en, p: p });
      });
      var stored = [];
      return todo.reduce(function (prev, t, i) {
        return prev.then(function () {
          progress({ phase: 'unpack', done: i, total: todo.length, text: 'Unpacking ' + t.p.entry + '...' });
          return extract(bytes, t.en, 'The 3.20 file').then(function (out) {
            if (out.length !== t.p.size) { throw DataError('size', t.p.entry + ' unpacked to ' + fmt(out.length) + ' bytes, not the ' + fmt(t.p.size) + ' it should be.'); }
            var chk = inspectPak(out);
            if (!chk.ok) { throw DataError('corrupt', t.p.entry + ' is damaged: ' + chk.why + '.'); }
            return sha256(out).then(function (hex) {
              return putRecord(t.p.path, out, 'point320', hooks, { sha256: hex }).then(function () { stored.push({ path: t.p.path, size: out.length, what: 'Quake II 3.20 point release' }); },
                function (e) { return storageError(e, 'the 3.20 files (' + t.p.entry + ' needs ' + mb(out.length) + ')').then(function (err) { err.stored = stored.slice(); throw err; }); });
            });
          });
        });
      }, Promise.resolve()).then(function () { return { stored: stored }; });
    });
  }

  // ---- Into the game's data directory -------------------------------------------------------------------------

  // ---- Files named by the page's address (?data=URL, repeatable) ---------------------------------------------

  // Opt-in: a site accepts data= links only under the path prefixes config.js's dataLinks lists (the folder its web
  // server restricts to the owner's network). Each data= value is a zip (or pk3) or one file (a .pak) on THIS site only,
  // under such a prefix. Nothing here reaches another site: the value is resolved against the page, its origin must be
  // the page's, the request sends cookies to this origin only and follows no redirect, and the answer's own address is
  // checked again. What arrives goes through addFiles like the player's own pick (zip-bomb limits, pak checks, placement,
  // a mod's code asks before it runs) and is kept as source 'link'; it never replaces a file the player put there. The
  // engine's id-pak rules are untouched: these files are never sent to relay players.
  var MAX_LINKS = 16;
  var PREFIX_OK = /^\/(?:[A-Za-z0-9_~!$&'()*+,;=:@-][A-Za-z0-9_.~!$&'()*+,;=:@-]*\/)+$/;

  // config.js's dataLinks -> { ok: [prefixes], bad: [notes] }. A prefix starts and ends with '/', has no empty, '.' or
  // '..' part and no escapes; '/' alone (the whole site) is not accepted.
  function linkPrefixes(list) {
    var ok = [], bad = [];
    if (list === undefined || list === null) { return { ok: ok, bad: bad }; }
    if (!Array.isArray(list)) { return { ok: ok, bad: ['dataLinks must be a list of path prefixes such as [\'/files/\']'] }; }
    list.forEach(function (p) {
      if (typeof p === 'string' && p.length <= 200 && PREFIX_OK.test(p) && p.split('/').every(function (x) { return x !== '.' && x !== '..'; })) {
        if (ok.indexOf(p) < 0) { ok.push(p); }
      } else { bad.push('dataLinks entry ' + JSON.stringify(p) + ' ignored: it must start and end with "/", name a folder (not the whole site) and have no "..", "//" or % in it'); }
    });
    return { ok: ok, bad: bad };
  }

  // value -> { url (absolute), name, shown } or throws a DataError('refused'). prefixes: the allowed path prefixes.
  function resolveLink(value, base, prefixes) {
    var raw = String(value).trim(), shown = '"' + (raw.length > 80 ? raw.slice(0, 77) + '...' : raw) + '"';
    var u;
    if (!raw) { throw DataError('refused', 'A data= link in the page address is empty.'); }
    try { u = new URL(raw, base); } catch (e) { throw DataError('refused', 'The data= link ' + shown + ' is not a web address.'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw DataError('refused', 'The data= link ' + shown + ' was refused: only http and https addresses are used.');
    }
    if (u.origin !== new URL(base).origin) {
      throw DataError('refused', 'The data= link ' + shown + ' was refused because it points to another site (' + u.host + '). This page only fetches game files from the site it came from.');
    }
    if (u.username || u.password) { throw DataError('refused', 'The data= link ' + shown + ' was refused: it has a user name or password in it.'); }
    // u.pathname has its "." and ".." parts resolved already. The prefix must match as written (an escaped letter does
    // not count), and escapes of "/", "\" and "." are never accepted: a server may read them differently.
    var allowed = (prefixes || []).filter(function (p) { return u.pathname.indexOf(p) === 0; });
    if (!allowed.length || /%2f|%5c|%2e/i.test(u.pathname)) {
      throw DataError('refused', 'The data= link ' + shown + ' was refused: this site takes data links only from ' + (prefixes && prefixes.length ? prefixes.join(' or ') : 'nowhere') + '.');
    }
    var name = '';
    try { name = decodeURIComponent(u.pathname.split('/').pop() || ''); } catch (e) { name = ''; }
    if (!name || !/^[^\/\\\0]+$/.test(name)) { throw DataError('refused', 'The data= link ' + shown + ' has no file name in it (it should end in a .zip, .pk3 or .pak file name).'); }
    u.hash = '';
    return { url: u.href, path: u.pathname, name: name, shown: shown };
  }

  function linkProblem(status, shown) {
    if (status === 404 || status === 410) { return 'The data= link ' + shown + ' was not found (' + status + '). Check the address.'; }
    if (status === 401 || status === 403) { return 'The data= link ' + shown + ' was refused by the web server (' + status + '). The server may only allow some computers (for example the local network) to fetch it.'; }
    return 'The data= link ' + shown + ' could not be fetched: the server answered ' + status + '.';
  }

  // One GET, same-origin checks included. Resolves { bytes, size, etag, modified } or rejects with a DataError.
  function fetchLink(r, base, progress, limit) {
    return fetch(r.url, { credentials: 'same-origin', redirect: 'error', cache: 'no-store' }).then(function (resp) {
      if (resp.url && new URL(resp.url).origin !== new URL(base).origin) {
        if (resp.body && resp.body.cancel) { resp.body.cancel().catch(noop); }
        throw DataError('refused', 'The data= link ' + r.shown + ' was refused: the answer came from another site.');
      }
      if (!resp.ok) { throw DataError('http', linkProblem(resp.status, r.shown), { status: resp.status }); }
      return readBody(resp, progress, r.name, limit).then(function (bytes) {
        return { bytes: bytes, size: bytes.length, etag: resp.headers.get('etag') || '', modified: resp.headers.get('last-modified') || '' };
      });
    }, function (e) {
      if (e && e.name === 'DataError') { throw e; }
      throw DataError('network', 'The data= link ' + r.shown + ' could not be fetched. The server may be unreachable or may only allow some computers, or the address redirects (redirects are not followed). Check the address and the network.');
    }).catch(function (e) {
      if (e && e.name === 'DataError') {
        if (e.kind === 'truncated' || e.kind === 'toobig') { e.message = 'The data= link ' + r.shown + ': ' + e.message; }
        throw e;
      }
      throw DataError('network', 'The data= link ' + r.shown + ' stopped arriving (' + describe(e) + '). Check the network and try again.');
    });
  }

  // A HEAD: { size, etag, modified }, or null when there is no answer to compare (a server that does not do HEAD, 405:
  // the file is then fetched with a GET as usual).
  function headLink(r, base) {
    return fetch(r.url, { method: 'HEAD', credentials: 'same-origin', redirect: 'error', cache: 'no-store' }).then(function (resp) {
      if (!resp.ok || (resp.url && new URL(resp.url).origin !== new URL(base).origin)) { return null; }
      return { size: +resp.headers.get('content-length') || 0, etag: resp.headers.get('etag') || '', modified: resp.headers.get('last-modified') || '' };
    }, function () { return null; });
  }

  // Whether what was installed from this address is still all there, unchanged in the browser's copy (size and SHA-256
  // per path), and is the same file on the server (some validator must be there on both sides and agree).
  function linkCurrent(rec, files, head) {
    if (!rec || !head || !rec.info || !Object.keys(rec.info).length) { return false; }
    var have = {};
    files.forEach(function (f) { have[f.path] = f; });
    var same = Object.keys(rec.info).every(function (p) {
      var f = have[p], i = rec.info[p];
      return f && f.size === i.size && (!i.sha256 || f.sha256 === i.sha256) && f.source === 'link';
    });
    if (!same) { return false; }
    var compared = false;
    if (head.size && rec.size) { if (head.size !== rec.size) { return false; } compared = true; }
    if (head.etag && rec.etag) { if (head.etag !== rec.etag) { return false; } compared = true; }
    if (head.modified && rec.modified) { if (head.modified !== rec.modified) { return false; } compared = true; }
    return compared;
  }

  // Puts back what a failed link install changed: what it wrote goes, what it replaced (the demo's or an earlier link's
  // record) comes back.
  function rollback(undo, hooks) {
    return openStore(hooks).then(function (st) {
      return undo.slice().reverse().reduce(function (p, u) {
        return p.then(function () { delete written[u.path]; return u.prev ? st.put(u.prev) : st.del(u.path); });
      }, Promise.resolve());
    }).catch(function (e) { console.warn('could not undo a failed link install:', e); });
  }

  // values: the data= values of the page address; base: the page's address; opts: { prefixes (required: the allowed
  // path prefixes, see linkPrefixes), limit (bytes, default 2 GB: per call, over all files) }. Resolves
  // { stored: [{ path, size, what }], from: [path of each link], fromCache, skipped, problems: [text] } or rejects with a
  // DataError. Every value is checked before anything is fetched. All or nothing: when the install fails part way (no
  // room, no pak0.pak) what this call stored is removed again and an earlier demo or link file it replaced is put back.
  function loadLinks(values, base, hooks, progress, opts) {
    progress = progress || noop;
    opts = opts || {};
    base = base || String(window.location.href);
    var cap = opts.limit != null ? opts.limit : MAX_UNPACKED;
    if (values.length > MAX_LINKS) { return Promise.reject(DataError('refused', 'The page address has ' + values.length + ' data= links; at most ' + MAX_LINKS + ' are used.')); }
    var rs, seen = {};
    try { rs = values.map(function (v) { return resolveLink(v, base, opts.prefixes); }); } catch (e) { return Promise.reject(e); }
    rs = rs.filter(function (r) { if (seen[r.url]) { return false; } seen[r.url] = true; return true; });   // twice is once
    var from = rs.map(function (r) { return r.path; });
    var undo = [];
    return Promise.all([getMeta('links', hooks), list(hooks)]).then(function (m) {
      var meta = (m[0] && m[0].value) || {}, files = m[1];
      return Promise.all(rs.map(function (r) {
        return own(meta, r.url) ? headLink(r, base).then(function (head) { return linkCurrent(meta[r.url], files, head); }) : false;
      })).then(function (cur) {
        if (cur.every(Boolean)) {
          var seenPath = {}, stored = [];
          rs.forEach(function (r) { Object.keys(meta[r.url].info).forEach(function (p) { if (!seenPath[p]) { seenPath[p] = 1; stored.push({ path: p, size: 0, what: 'already installed' }); } }); });
          return { stored: stored, from: from, fromCache: true, skipped: 0, problems: [] };
        }
        var got = [], sum = 0;
        return rs.reduce(function (p, r, i) {
          return p.then(function () {
            progress({ phase: 'download', text: 'Fetching ' + r.name + ' (' + (i + 1) + ' of ' + rs.length + ')...' });
            return fetchLink(r, base, progress, cap - sum).then(function (g) { sum += g.size; got.push({ r: r, g: g }); });
          });
        }, Promise.resolve()).then(function () {
          var exe = got.filter(function (x) { return /\.exe$/i.test(x.r.name); })[0];
          if (exe) { throw DataError('wrongfile', 'The data= link ' + exe.r.shown + ' is a program, not a zip or pak file.'); }
          return collect(got.map(function (x) { return new File([x.g.bytes], x.r.name); }), hooks, []);
        }).then(function (c) {
          return addFiles(c.items, hooks, progress, 'link', undo).then(function (res) {
            // each address's size and validators, and size and SHA-256 of every path this call stored (a path changed
            // later makes the address stale)
            return list(hooks).then(function (now) {
              var info = {};
              res.stored.forEach(function (s) {
                var f = now.filter(function (x) { return x.path === s.path; })[0];
                info[s.path] = { size: f ? f.size : s.size, sha256: (f && f.sha256) || '' };
              });
              got.forEach(function (x) { meta[x.r.url] = { size: x.g.size, etag: x.g.etag, modified: x.g.modified, info: info }; });
              return putMeta('links', meta, hooks);
            }).then(function () { return { stored: res.stored, from: from, fromCache: false, skipped: res.skipped, problems: res.problems }; });
          }).catch(function (e) {
            // an error of the install itself: nothing of this call stays
            return rollback(undo, hooks).then(function () {
              if (e && e.name === 'DataError') {
                e.message = e.message.replace(/ ?\(The other files you picked were kept\.\)/, '');
                if (undo.length || (e.stored && e.stored.length)) { e.message += ' Nothing from the data link was kept.'; }
                e.stored = [];
              }
              throw e;
            });
          });
        });
      });
    }).catch(function (e) {
      // what addFiles and the zip reader say is about "these files": here it is about a link
      if (e && e.name === 'DataError' && !/^The data= link|^A data= link|^The page address/.test(e.message) && e.kind !== 'quota' && e.kind !== 'storage') {
        e.message = 'The files from the data= link are not usable. ' + e.message;
      }
      throw e;
    });
  }

  // Writes every kept file into FS below dataDir, one at a time (skipping what an earlier call already wrote and that has
  // not changed since). mkdirs(path) makes the folders. Resolves the list of what is kept.
  var written = {};
  // Program code goes into the data directory only as a mod's own game.wasm (never over an official game's module).
  function installable(path) {
    var m = /^([^/]+)\/game\.wasm$/.exec(path);
    if (m) { return MOD_DIR.test(m[1]) && !own(GAME_DIRS, m[1]); }
    return !PROGRAM.test(path.split('/').pop());
  }
  function install(FS, dataDir, mkdirs, hooks, progress) {
    progress = progress || noop;
    return list(hooks).then(function (files) {
      return files.reduce(function (p, f, i) {
        return p.then(function () {
          if (written[f.path] === f.storedAt) { return; }
          if (!installable(f.path)) { console.warn('not installing ' + f.path + ': a program file that is not a mod\'s game.wasm'); return; }
          progress({ phase: 'install', done: i, total: files.length, text: 'Preparing ' + f.path + '...' });
          return getRecord(f.path, hooks).then(function (rec) {
            if (!rec) { return; }
            var dest = dataDir + '/' + f.path;
            mkdirs(dest.slice(0, dest.lastIndexOf('/')));
            FS.writeFile(dest, new Uint8Array(rec.bytes));
            written[f.path] = f.storedAt;
          });
        });
      }, Promise.resolve()).then(function () { return files; });
    });
  }

  window.Q2Data = {
    loadDemo: loadDemo, loadLinks: loadLinks, resolveLink: resolveLink, linkPrefixes: linkPrefixes, MAX_LINKS: MAX_LINKS, addDemo: fromArchive, addFiles: addFiles, addPoint320: addPoint320, collect: collect, filesOfDrop: filesOfDrop,
    install: install, list: list, forgetAll: forgetAll, removeDir: removeDir, checkModule: checkModule, MAX_MODULE: MAX_MODULE, MOD_DIR: MOD_DIR, askPersistent: askPersistent, getRecord: getRecord,
    sha256: sha256, sha256js: sha256js, md5: md5, known: known, gameByContent: gameByContent, crc32: crc32, inspectPak: inspectPak, targetFor: targetFor, mb: mb, fmt: fmt,
    zip: { entries: zipEntries, extract: extract }, isVolatile: function () { return volatileStore; }, DataError: DataError, describe: describe,
    errorKinds: ['http', 'network', 'truncated', 'size', 'corrupt', 'nozip', 'nopak0', 'wrongfile', 'quota', 'storage', 'toobig', 'config', 'refused', 'cancelled']
  };
})();
