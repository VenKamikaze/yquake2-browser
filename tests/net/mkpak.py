#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-or-later
#
# Writes a Quake II pak file of generated stand-in files (tests only):
#
#   mkpak.py OUT.pak NAME=SIZE [NAME=SIZE ...]
#
# Each file gets SIZE bytes derived from its name (the same every time), so
# that nothing of anyone's game data is needed.
import hashlib
import struct
import sys


def content(name, size):
    out = b""
    n = 0
    while len(out) < size:
        out += hashlib.sha256(("%s:%d" % (name, n)).encode()).digest()
        n += 1
    return out[:size]


def main():
    if len(sys.argv) < 3:
        sys.exit(__doc__)
    out = sys.argv[1]
    body = b""
    entries = []
    for spec in sys.argv[2:]:
        name, size = spec.rsplit("=", 1)
        data = content(name, int(size))
        entries.append((name, 12 + len(body), len(data)))
        body += data
    directory = b"".join(struct.pack("<56sii", n.encode(), off, ln) for n, off, ln in entries)
    with open(out, "wb") as f:
        f.write(struct.pack("<4sii", b"PACK", 12 + len(body), len(directory)))
        f.write(body)
        f.write(directory)


main()
