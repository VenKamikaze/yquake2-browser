// SPDX-License-Identifier: GPL-2.0-or-later
//
// Generated stand-ins for game data (tests only): paks, zips and a fake self-extracting archive whose contents are made
// up from the file names, so that no retail data is needed and nothing is committed. Real retail hashes are only
// checked by tests/web/gamedata-table.js, against the documents.
'use strict';
const crypto = require('crypto');
const zlib = require('zlib');

// size bytes derived from a name, the same every time
function bytesOf(name, size) {
  const out = Buffer.alloc(size);
  let at = 0, n = 0;
  while (at < size) {
    const h = crypto.createHash('sha256').update(`${name}:${n++}`).digest();
    h.copy(out, at, 0, Math.min(32, size - at));
    at += 32;
  }
  return out;
}

// A Quake II pak: files is { 'maps/base1.bsp': 5000, ... } (name -> size or a Buffer).
function makePak(files) {
  const names = Object.keys(files);
  const bodies = names.map((n) => (Buffer.isBuffer(files[n]) ? files[n] : bytesOf(n, files[n])));
  const body = Buffer.concat(bodies);
  const dir = Buffer.alloc(64 * names.length);
  let off = 12;
  names.forEach((n, i) => {
    dir.write(n, i * 64, 56, 'latin1');
    dir.writeInt32LE(off, i * 64 + 56);
    dir.writeInt32LE(bodies[i].length, i * 64 + 60);
    off += bodies[i].length;
  });
  const head = Buffer.alloc(12);
  head.write('PACK', 0, 'latin1');
  head.writeInt32LE(12 + body.length, 4);
  head.writeInt32LE(dir.length, 8);
  return Buffer.concat([head, body, dir]);
}

// A zip of entries { name: Buffer|number }, deflated (or stored with {store:true}). stub: bytes put in front, as a
// self-extracting program is; the offsets then stay relative to the zip's own start (the other kind of .exe).
// opts.usize: { name: n } writes n as that entry's size in the directory whatever it really is (a zip bomb stand-in).
function makeZip(entries, opts) {
  opts = opts || {};
  const stub = opts.stub || Buffer.alloc(0);
  const parts = [], central = [];
  let off = 0;
  Object.keys(entries).forEach((name) => {
    const data = Buffer.isBuffer(entries[name]) ? entries[name] : bytesOf(name, entries[name]);
    const method = opts.store ? 0 : 8;
    const comp = method ? zlib.deflateRawSync(data) : data;
    const crc = zlib.crc32(data) >>> 0;
    const nm = Buffer.from(name, 'latin1');
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method, 8);
    const usize = opts.usize && opts.usize[name] !== undefined ? opts.usize[name] : data.length;      // a lie, for the tests of bombs
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(usize, 22); lh.writeUInt16LE(nm.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(method, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(usize, 24); ch.writeUInt16LE(nm.length, 28);
    ch.writeUInt32LE(off + (opts.absolute ? stub.length : 0), 42);
    parts.push(lh, nm, comp);
    central.push(ch, nm);
    off += 30 + nm.length + comp.length;
  });
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(entries).length, 8); end.writeUInt16LE(Object.keys(entries).length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(off + (opts.absolute ? stub.length : 0), 16);
  return Buffer.concat([stub, ...parts, cd, end]);
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

// A retail-shaped install: { 'Quake2/baseq2/pak0.pak': Buffer, ... }
function retailInstall(prefix) {
  prefix = prefix || 'Quake2/';
  const f = {};
  f[prefix + 'baseq2/pak0.pak'] = makePak({ 'maps/base1.bsp': 70000, 'maps/base2.bsp': 40000, 'pics/colormap.pcx': 800, 'models/items/armor/body/tris.md2': 3000 });
  f[prefix + 'baseq2/pak1.pak'] = makePak({ 'maps/q2dm1.bsp': 30000 });
  f[prefix + 'baseq2/players/male/tris.md2'] = bytesOf('male', 4000);
  f[prefix + 'baseq2/players/male/skin.pcx'] = bytesOf('skin', 2000);
  f[prefix + 'baseq2/video/idlog.cin'] = bytesOf('cin', 30000);
  f[prefix + 'baseq2/music/track02.ogg'] = Buffer.concat([Buffer.from('OggS'), bytesOf('ogg', 3000)]);
  f[prefix + 'ctf/pak0.pak'] = makePak({ 'maps/q2ctf1.bsp': 50000, 'ctf/flag.md2': 1000 });
  f[prefix + 'quake2.exe'] = bytesOf('exe', 5000);          // not game data: left out
  f[prefix + 'baseq2/gamex86.dll'] = bytesOf('dll', 5000);  // neither
  return f;
}

// ---- stand-in game modules (C8b): a real game.wasm with a few bytes changed, so that it is a mod's, not the site's ----

function leb(n) {
  const out = [];
  do { let b = n & 127; n >>>= 7; if (n) { b |= 128; } out.push(b); } while (n);
  return Buffer.from(out);
}
function readLeb(b, at) {
  let n = 0, shift = 0, x;
  do { x = b[at++]; n += (x & 127) * Math.pow(2, shift); shift += 7; } while (x & 128);
  return [n, at];
}
// A WebAssembly custom section (id 0): name and payload. A module may have them anywhere; the loader ignores them.
function customSection(name, payload) {
  const nm = Buffer.from(name), body = Buffer.concat([leb(nm.length), nm, Buffer.from(payload)]);
  return Buffer.concat([Buffer.from([0]), leb(body.length), body]);
}
// The module with one more custom section at its end: the same code, another SHA-256 (a "mod", or its next version).
function withSection(wasm, name, payload) { return Buffer.concat([wasm, customSection(name, payload)]); }
// The module with one imported function renamed (module "env"): from the game ABI to something the engine must refuse.
function renameImport(wasm, from, to) {
  const out = [wasm.subarray(0, 8)];
  let at = 8, done = false;
  while (at < wasm.length) {
    const id = wasm[at];
    let [size, p] = readLeb(wasm, at + 1);
    const end = p + size;
    if (id !== 2) { out.push(wasm.subarray(at, end)); at = end; continue; }
    let [count, q] = readLeb(wasm, p);
    const entries = [];
    for (let i = 0; i < count; i++) {
      let mlen, nlen;
      [mlen, q] = readLeb(wasm, q); const mod = wasm.subarray(q, q + mlen).toString(); q += mlen;
      [nlen, q] = readLeb(wasm, q); let name = wasm.subarray(q, q + nlen).toString(); q += nlen;
      const kind = wasm[q], d0 = q;
      q++;
      if (kind === 0) { [, q] = readLeb(wasm, q); }                            // function: type index
      else if (kind === 1) { q++; const f = wasm[q++]; [, q] = readLeb(wasm, q); if (f & 1) { [, q] = readLeb(wasm, q); } }   // table
      else if (kind === 2) { const f = wasm[q++]; [, q] = readLeb(wasm, q); if (f & 1) { [, q] = readLeb(wasm, q); } }        // memory
      else if (kind === 3) { q += 2; }                                         // global: type, mutability
      else if (kind === 4) { q++; [, q] = readLeb(wasm, q); }                  // tag
      else { throw new Error('renameImport: unknown import kind ' + kind); }
      if (mod === 'env' && kind === 0 && name === from && !done) { name = to; done = true; }
      const m = Buffer.from(mod), n = Buffer.from(name);
      entries.push(Buffer.concat([leb(m.length), m, leb(n.length), n, wasm.subarray(d0, q)]));
    }
    const body = Buffer.concat([leb(count)].concat(entries));
    out.push(Buffer.from([2]), leb(body.length), body);
    at = end;
  }
  if (!done) { throw new Error('renameImport: no env import ' + from); }
  return Buffer.concat(out);
}

// The module with one more subsection at the end of its dylink.0 section (the first section, as the loader reads it):
// type 2 lists libraries the loader must load with the module ("needed"), type 5 where to look for them ("runtime path").
function withDylink(wasm, type, payload) {
  if (wasm[8] !== 0) { throw new Error('withDylink: the first section is not a custom section'); }
  const [size, p] = readLeb(wasm, 9);
  const end = p + size;
  const [nlen, q] = readLeb(wasm, p);
  if (wasm.subarray(q, q + nlen).toString() !== 'dylink.0') { throw new Error('withDylink: the first section is not dylink.0'); }
  const sub = Buffer.concat([Buffer.from([type]), leb(payload.length), Buffer.from(payload)]);
  const body = Buffer.concat([wasm.subarray(p, end), sub]);
  return Buffer.concat([wasm.subarray(0, 8), Buffer.from([0]), leb(body.length), body, wasm.subarray(end)]);
}
// A dylink.0 string list (needed libraries, runtime paths).
function stringList(names) {
  return Buffer.concat([leb(names.length)].concat(names.map((n) => { const b = Buffer.from(n); return Buffer.concat([leb(b.length), b]); })));
}
// The module asking the loader to load these files with it.
function withNeeded(wasm, names) { return withDylink(wasm, 2, stringList(names)); }

module.exports = { bytesOf, makePak, makeZip, sha256, retailInstall, customSection, withSection, renameImport, withDylink, stringList, withNeeded };
